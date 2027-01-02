import { describeThrown, reportCrash } from "#/crash_report.ts";
import { createClientOnlyFn } from "@tanstack/react-start";
import { proxy, transfer, wrap } from "comlink";
import {
  CanvasCourierHost,
  type CanvasCourierTransport,
  type CanvasCourierSurface,
  type CanvasSize,
  type SharedCanvasInputConfig,
} from "#/canvas_courier/index.ts";
import type { AwbrnMapDocument } from "#/maps/map_document.ts";
import type { ObservedTransition } from "#/wasm/awbrn_server.js";
import type {
  BattleCatalog,
  BattleForecastResponse,
  BattleRequestWire,
  DeleteUnitCommandRequested,
  Dismissal,
  EditorCommand,
  EditorPalette,
  EditorStateChanged,
  GameEvent,
  MatchPlayers,
  MoveCommandRequested,
  MovePlannerSetup,
  MovePlannerSummary,
  ReplaySpeed,
  Tile,
  UnloadCommandRequested,
} from "#/wasm/awbrn_wasm.js";
import type { PlayerCommand } from "#/matches/match_protocol.ts";
import type { CanvasPoint, GameSurfaces, Lesson, PlannerLuck } from "./worker_module";
import {
  chooseRendererMode,
  engineBuildFor,
  probeRendererCapabilities,
} from "./render/choose_renderer";
import { lazyCompanion } from "./render/compare/lazy_companion";
import type { CompareView } from "./render/compare/lazy_companion";
import type { RendererMode } from "./render/renderer_mode";
import { gameAssetPaths } from "./asset_manifest";
import { boardAnimates, REDUCED_MOTION, useAnimationsChoice } from "./board_animations";
import { useGameStore } from "./store";
import type { GameWorker } from "./worker_types";
import type { BoardNews } from "./event_post";
import { spawnGameWorker } from "./spawn_worker";

type GameInstance = Awaited<ReturnType<GameWorker["createGame"]>>;

/** Frame stepping and frame timings in the worker, for tools that drive the page. */
export type GameDebug = Awaited<ReturnType<GameInstance["debug"]>>;

/** The comparisons of a game that draws with both renderers. */
export type GameParity = NonNullable<Awaited<ReturnType<GameInstance["parity"]>>>;

/**
 * Why a page has no engine: it crashed, it could not be started, or this
 * browser cannot draw its board.
 */
export type EngineFailure = "crashed" | "unstarted" | "noWebgl2";

/** The tools asked of one game, kept for as long as it lives. */
interface GameTools {
  readonly game: GameInstance;
  debug?: Promise<GameDebug>;
  parity?: Promise<GameParity | null>;
}

/** `asked`, kept as `tools[key]` only while it has not failed, so a failure is asked again. */
function forgetOnFailure<K extends "debug" | "parity">(
  tools: GameTools,
  key: K,
  asked: NonNullable<GameTools[K]>,
): NonNullable<GameTools[K]> {
  // Nothing asks again until this runs: `tools[key]` is still `asked`.
  asked.catch(() => delete tools[key]);
  return asked;
}

/** The speeds a viewer can choose, slowest first. */
export const REPLAY_SPEEDS: readonly ReplaySpeed[] = [1, 2, 4];

/** The viewer's motion preference, when this page can read one. */
function reducedMotionQuery(): MediaQueryList | undefined {
  return typeof window !== "undefined" && typeof window.matchMedia === "function"
    ? window.matchMedia(REDUCED_MOTION)
    : undefined;
}

/**
 * Whether the page's primary pointer is a finger, when this page can say.
 * A touch laptop's mouse is its primary pointer, and it keeps its hover.
 */
function coarsePointerQuery(): MediaQueryList | undefined {
  return typeof window !== "undefined" && typeof window.matchMedia === "function"
    ? window.matchMedia("(pointer: coarse)")
    : undefined;
}

export interface GameRunnerOptions {
  /**
   * Loads the layout of Bevy's canvas beside Pixi's under `?renderer=compare`.
   * Given by the page, which compiles its styles; without it a comparing
   * runner draws with Pixi alone.
   */
  compareView?: () => Promise<CompareView>;
  /** The board is only watched, so it opens at any scale, however small for a finger. */
  isWatched?: boolean;
}

/**
 * One match page's hold on the board: made once per page, for its match. A
 * board is loaded for one, and takes read-back positions only from it, so a
 * page that has gone takes nothing onto the next one's board, even the board
 * of the same match opened again. A page that reads the match's archive
 * holds the board as `isArchive`: the live page of the same match does not
 * keep its board, nor it the live page's.
 */
export interface MatchBoardKey {
  readonly matchId: string;
  readonly isArchive?: boolean;
}

/**
 * How a board asked for ended: it opened, it failed to (and why), the engine
 * refused it, or a board asked for after it came first. Only the request
 * that asked for a board hears how it ended, so a page never shows another
 * page's failure.
 */
export type BoardOutcome =
  | { kind: "opened" }
  | { kind: "failed"; reason: string }
  | { kind: "refused"; error: unknown }
  | { kind: "superseded" };

/** A board asked for, by the number the engine knows it by. */
export interface BoardHandle {
  /** The runner's number for the board, which the engine says back of it. */
  readonly ticket: number;
  /**
   * Settles true once the engine has taken the board, and false if a board
   * asked for after it took its place first: before it was sent, or before
   * the engine's answer reached the page. Rejected with the engine's word if
   * the engine refuses it.
   */
  readonly accepted: Promise<boolean>;
  /** Settles once with how the board ended. */
  readonly outcome: Promise<BoardOutcome>;
  /**
   * Settles with why, should the board fail once it has opened: a live match
   * whose position cannot be set up on its map. The engine then holds no
   * board, as after a board that failed to open. Never settles otherwise.
   */
  readonly broken: Promise<string>;
}

/**
 * The one way out of a board asked for, settled once, and the way a board
 * that opened says it failed since.
 */
interface Waiting {
  settle(outcome: BoardOutcome): void;
  breaks(reason: string): void;
}

/**
 * One call for the engine, in the runner's mailbox. A board read from a file
 * waits in its place (`isWaiting`) until it is read, and what was posted
 * after it waits behind it. A board request (`ticket`) is dropped unsent
 * once another is asked for after it.
 */
interface Letter {
  readonly ticket?: number;
  isWaiting: boolean;
  send(game: GameInstance): void;
  /** The letter will never be sent. */
  drop(error?: unknown): void;
}

/** A board that never reached the engine. */
const SUPERSEDED: BoardOutcome = { kind: "superseded" };

/**
 * How a board that never opens fails after opening: never. Each handle has
 * its own, so what waits on one goes with its handle rather than living as
 * long as the page.
 */
function never(): Promise<never> {
  return new Promise<never>(() => {});
}

export class GameRunner {
  readonly host = new CanvasCourierHost(
    "",
    (surface, transport) => {
      this.startSurface(surface, transport);
    },
    {
      // Comparing the renderers draws Bevy's frame on a second canvas.
      companion: () => {
        const load = this.options.compareView;
        if (this.rendererMode() !== "compare" || !load) return undefined;
        return lazyCompanion((this.compareViewLoad ??= load()), () => this.parityControl());
      },
    },
  );
  private battleCatalogPromise: Promise<BattleCatalog> | undefined;
  private compareViewLoad: Promise<CompareView> | undefined;
  /** Takes `window.__awbrnParity` away again, once it is installed. */
  private uninstallParity: (() => void) | undefined;
  private parityInstalling = false;
  private editorPalettes = new Map<string, Promise<EditorPalette>>();
  private createGamePromise: Promise<GameInstance> | undefined;
  private game: GameInstance | undefined;
  private readonly gameTools = new WeakMap<GameInstance, GameTools>();
  /**
   * The boards asked for so far. Each takes the next number, which the
   * engine says back as that board opens and on everything it says of it.
   * The count only grows, so no two boards share a number.
   */
  private counted = 0;
  /**
   * The calls for the engine not yet sent, in the order the page made them.
   * The page decides and sends in one step: nothing awaits between, so the
   * engine hears every call in the order the page made it.
   */
  private readonly mailbox: Letter[] = [];
  /** The boards asked for whose end is not yet known, by number. */
  private readonly waiting = new Map<number, Waiting>();
  /**
   * The board that opened last, by number, while no board has been taken
   * after it: the one board that can still fail.
   */
  private opened: { ticket: number; breaks: (reason: string) => void } | null = null;
  /**
   * The empty board the last one was left for ({@link leaveBoard}), as a
   * match page claims the runner or an archive is closed. What a board
   * before it says is dropped from that moment.
   */
  private floor = 0;
  /**
   * The page the board was last claimed for. The runner outlives a match
   * page, and a page going away can still be answered: a position it read
   * back that lands after the next page's board has begun. Only what that
   * page sends is put on its board.
   */
  private boardKey: MatchBoardKey | null = null;
  /** The pages whose place another has taken: what they ask for is dropped. */
  private readonly retired = new WeakSet<MatchBoardKey>();
  private editorStateHandler: ((state: EditorStateChanged) => void) | undefined;
  /**
   * The last report the board sent, kept for a handler that arrives after it.
   *
   * The board reports once as soon as it is built, and the screen registers
   * its handler when React mounts the page. Neither waits for the other, so a
   * board that opens quickly can report into nobody and then say nothing more
   * until the first edit — leaving the screen with no loaded brush, no fold
   * and no muster, all of which the board already knew.
   */
  private editorState: EditorStateChanged | undefined;
  private liveCommandHandler: ((command: PlayerCommand) => void) | undefined;
  private endTurnRequestHandler: (() => void) | undefined;
  private rawWorker: Worker | undefined;
  private surfaceVersion = 0;
  private disposed = false;
  private mode: RendererMode | undefined;
  private worker: GameWorker | undefined;
  private failure: EngineFailure | null = null;
  private readonly failureListeners = new Set<() => void>();
  private readonly motionQuery = reducedMotionQuery();
  private readonly forwardMotionPreference = (event: MediaQueryListEvent) => {
    void this.game?.setReducedMotion(event.matches);
    this.forwardStillBoard();
  };
  private readonly forwardStillBoard = () => {
    void this.game?.setStillBoard(this.isBoardStill());
  };
  /** Set with the game: a server render makes runners that are never disposed. */
  private forgetAnimationsChoice: (() => void) | undefined;
  private readonly pointerQuery: MediaQueryList | undefined;
  /**
   * A screen that becomes a finger's, such as a tablet folding its keyboard
   * away. The engine latches a touch session, so only the change to a finger
   * is sent: a pointer turning fine again would change nothing there.
   */
  private readonly forwardCoarsePointer = (event: MediaQueryListEvent) => {
    if (event.matches) void this.game?.setCoarsePointer(true);
  };

  constructor(private readonly options: GameRunnerOptions = {}) {
    // The engine's remotes are kept out of anything that walks a runner's
    // fields, such as a devtools preview of the `runner` prop. Printing a
    // remote's property (`${game.name}`) sends the read to the worker, which
    // throws "Cannot convert object to primitive value".
    for (const key of ["createGamePromise", "game", "worker"]) {
      Object.defineProperty(this, key, { enumerable: false, writable: true, value: undefined });
    }
    this.motionQuery?.addEventListener?.("change", this.forwardMotionPreference);
    this.pointerQuery = this.options.isWatched ? undefined : coarsePointerQuery();
    this.pointerQuery?.addEventListener?.("change", this.forwardCoarsePointer);
  }

  private startSurface(surface: CanvasCourierSurface, transport: CanvasCourierTransport): void {
    if (this.surfaceVersion > 0) {
      // A renewed canvas takes a new worker. The board the last one was
      // putting away goes with it, unanswered: nothing waits on it.
      this.rawWorker?.terminate();
      this.rawWorker = undefined;
      this.worker = undefined;
      this.game = undefined;
      this.createGamePromise = undefined;
      this.battleCatalogPromise = undefined;
    }
    const version = ++this.surfaceVersion;

    const size = transport.currentSize();
    const { offscreen, companion } = surface;
    for (const canvas of [offscreen, companion?.offscreen]) {
      if (!canvas) continue;
      canvas.width = size.width;
      canvas.height = size.height;
    }
    const mode = this.rendererMode();
    const surfaces: GameSurfaces =
      mode === "bevy"
        ? { mode, bevy: offscreen }
        : mode === "compare" && companion
          ? { mode, pixi: offscreen, bevy: companion.offscreen }
          : { mode: "pixi", pixi: offscreen };
    if (import.meta.env.DEV || mode === "compare") this.installParity();

    void this.ensureGame(surfaces, size, transport.inputConfig, version).catch((error) => {
      if (version === this.surfaceVersion) {
        console.error("GameRunner failed to initialize:", error);
      }
    });
  }

  /**
   * Put an archive on the board. A file is read here, in the board's place
   * in the mailbox: what the page sends after it waits for it, and a board
   * asked for while it is read takes its place, unsent.
   *
   * `isCurrent` is asked again as the archive is sent: the engine can still
   * be made ready after the page has gone, and the archive is not sent then.
   */
  loadReplay(
    source: File | FileSystemFileHandle | Uint8Array,
    isCurrent?: () => boolean,
  ): BoardHandle {
    if (source instanceof Uint8Array) {
      return this.askForBoard((game, ticket) => game.newReplay(source, ticket), { isCurrent });
    }
    return this.askForBoard((game, ticket, bytes) => game.newReplay(bytes!, ticket), {
      read: replayBytes(source),
      isCurrent,
    });
  }

  /** The name, game and players of a move planner file, read without a board. */
  async readMovePlanner(data: Uint8Array): Promise<MovePlannerSummary> {
    return this.getWorker().readMovePlanner(data);
  }

  /**
   * Put a move planner board on the screen as a local game with `setup`. The
   * first player has the turn, and the board shows where that player's super
   * power strikes.
   */
  loadMovePlanner(data: Uint8Array, setup: MovePlannerSetup): BoardHandle {
    return this.askForBoard((game, ticket) => game.loadMovePlanner(data, setup, ticket));
  }

  /**
   * Give an order on the planner board for the army whose turn it is. The
   * engine runs it, and puts the board's selection back if the rules refuse
   * it.
   */
  plannerOrder(command: PlayerCommand): Promise<void> {
    return this.post((game) => game.plannerOrder(command));
  }

  /** Change the planner board. The engine reports the result as new strikes. */
  editPlanner(
    edit:
      | { type: "undo" }
      | { type: "redo" }
      | { type: "reset" }
      | { type: "setHp"; unitId: number; hp: number }
      | { type: "delete"; unitId: number },
  ): Promise<void> {
    return this.post((game) => {
      switch (edit.type) {
        case "undo":
          return game.plannerUndo();
        case "redo":
          return game.plannerRedo();
        case "reset":
          return game.plannerReset();
        case "setHp":
          return game.plannerSetHp(edit.unitId, edit.hp);
        case "delete":
          return game.plannerDeleteUnit(edit.unitId);
      }
    });
  }

  /**
   * Preview the super power strikes of `playerId` on the planner board, on
   * every army's turn, or preview no strikes.
   */
  setPlannerPreviewedPlayer(playerId: number | null): Promise<void> {
    return this.post((game) => game.plannerSetPreviewedPlayer(playerId));
  }

  /**
   * Show each unit's HP after all planned strikes on the planner board, or
   * show its current HP again.
   */
  setPlannerAfterStrikes(on: boolean): Promise<void> {
    return this.post((game) => game.plannerSetAfterStrikes(on));
  }

  /** Set where each luck roll of a planner attack lands in its range. */
  setPlannerLuck(luck: PlannerLuck): Promise<void> {
    return this.post((game) => game.plannerSetLuck(luck));
  }

  /**
   * Open a lesson on the position `lesson` writes, refused with why when it
   * makes none. The store's `lesson` says how it stands each time the board
   * comes to rest.
   */
  loadLesson(lesson: Lesson): BoardHandle {
    return this.askForBoard((game, ticket) => game.loadLesson(lesson, ticket));
  }

  /**
   * Put the lesson back as it stood after `position` orders, as a report
   * numbered it, with nothing more of a script to play. 0 is where it opened.
   */
  returnLesson(position: number): BoardHandle {
    return this.askForBoard((game, ticket) => game.returnLesson(position, ticket));
  }

  /**
   * Give the player's order in the lesson, as the live command handler was
   * told it. Refused, with the board's selection put back, when the rules do
   * not allow it or the turn is not the player's. A page that will not have
   * the order calls {@link rejectPendingCommand} instead.
   */
  lessonOrder(command: PlayerCommand): Promise<void> {
    return this.post((game) => game.lessonOrder(command));
  }

  /**
   * Play `order` in the lesson for the enemy, in its turn and once the board
   * is at rest. The report comes even when the rules do not allow it.
   */
  playLesson(order: PlayerCommand): Promise<void> {
    return this.post((game) => game.lessonPlay(order));
  }

  /** Have the Easy CPU play a turn in the lesson for the army that has it. */
  playLessonCpu(): Promise<void> {
    return this.post((game) => game.lessonPlayCpu());
  }

  /**
   * Watch a loaded archive through one seat's eyes, or through none.
   *
   * `playerId` is the seat and `followsActivePlayer` puts the view on whoever
   * holds the turn. What each seat could see is already held beside the board,
   * so a change here re-selects a projection rather than replaying anything.
   */
  setReplayViewpoint(playerId: number | null, followsActivePlayer: boolean): Promise<void> {
    return this.post((game) => game.setReplayViewpoint(playerId, followsActivePlayer));
  }

  loadMapPreview(mapId: number): BoardHandle {
    return this.askForBoard((game, ticket) => game.loadMapPreview(mapId, ticket));
  }

  /**
   * Load a match's map with no board behind it, each seat's holdings in the
   * army `players` say it sat in, as a live board draws them. `isUnseen` draws
   * it wholly in fog: somebody watching a fogged match sees no tile of it. Its
   * opening units go with it, as the seats' armies are read from them too, and
   * a board with nothing behind it draws none.
   */
  loadMatchMap(
    board: MatchBoardKey,
    map: AwbrnMapDocument,
    players: MatchPlayers,
    isUnseen = false,
  ): BoardHandle {
    return this.askForMatchBoard(board, (game, ticket) =>
      game.loadMatchMap(map, players, isUnseen, ticket),
    );
  }

  /**
   * Load a live match as it stands after its action numbered `index`. The
   * moves sent for it after that number are played on it as it opens, and
   * the ones before dropped: the engine holds them by match, viewer and
   * number. `keepView` is for the board already shown, sent again as after a
   * reconnect: the view stays as the player left it.
   */
  loadLiveMatch(
    board: MatchBoardKey,
    map: AwbrnMapDocument,
    players: MatchPlayers,
    observation: unknown,
    index: number,
    keepView = false,
  ): BoardHandle {
    return this.askForMatchBoard(board, (game, ticket) =>
      game.loadLiveMatch(map, players, observation, board.matchId, index, keepView, ticket),
    );
  }

  /**
   * Take the board for a match page as it opens, before its connection has
   * sent anything. What another page asked for, or reads back, is dropped. A
   * page for another match, or for the same match's archive in place of its
   * live board or the other way round, starts from an empty store, and the
   * engine puts the last board away: until this page's board comes, which
   * may be never, the page shows none, rather than the last match's units,
   * sight, day and funds under its own name.
   */
  claimBoard(board: MatchBoardKey): void {
    if (board === this.boardKey || this.disposed) return;
    const previous = this.boardKey;
    if (previous !== null) this.retired.add(previous);
    this.boardKey = board;
    if (
      previous !== null &&
      previous.matchId === board.matchId &&
      Boolean(previous.isArchive) === Boolean(board.isArchive)
    ) {
      // The last page's board, still unsent, is not this page's: its own
      // comes when its connection sends it.
      this.dropUnsentBoards();
      return;
    }
    this.leaveBoard();
  }

  /**
   * Leave the board for none, as an archive is closed: the store is emptied,
   * and a board still on its way is not opened. From here nothing the last
   * board says reaches the page: the engine is told to put it away, and the
   * page drops what it said before, even what is still on its way.
   */
  leaveBoard(): void {
    if (this.disposed) return;
    useGameStore.getState().actions.reset();
    this.editorState = undefined;
    // A board left for none is never refused.
    const { ticket, accepted } = this.askForBoard((game, ticket) => game.leaveMatchBoard(ticket));
    this.floor = ticket;
    accepted.catch((error: unknown) => {
      console.error("The last board could not be put away:", error);
    });
  }

  /**
   * Ask the engine for a board, numbered as the next counted, in its place in
   * the mailbox. A board asked for before it and not yet sent is dropped: it
   * would only be put away again.
   */
  private askForBoard(
    ask: (game: GameInstance, ticket: number, bytes?: Uint8Array) => Promise<void>,
    { read, isCurrent }: { read?: Promise<Uint8Array>; isCurrent?: () => boolean } = {},
  ): BoardHandle {
    if (this.disposed) return refusedBoard(new Error("GameRunner is disposed"));
    const ticket = ++this.counted;
    let settle!: (outcome: BoardOutcome) => void;
    const outcome = new Promise<BoardOutcome>((resolve) => (settle = resolve));
    let breaks!: (reason: string) => void;
    const broken = new Promise<string>((resolve) => (breaks = resolve));
    let accept!: (taken: boolean) => void;
    let refuse!: (error: unknown) => void;
    const accepted = new Promise<boolean>((resolve, reject) => {
      accept = resolve;
      refuse = reject;
    });
    // A page that only waits for how the board ended hears a refusal there.
    accepted.catch(ignore);
    const end = (ended: BoardOutcome) => {
      if (!this.waiting.has(ticket)) return;
      this.waiting.delete(ticket);
      settle(ended);
      if (ended.kind === "superseded") accept(false);
    };
    this.waiting.set(ticket, { settle: end, breaks });
    this.dropUnsentBoards();

    let bytes: Uint8Array | undefined;
    const letter: Letter = {
      ticket,
      isWaiting: read !== undefined,
      send: (game) => {
        // A page that has gone asks for nothing: it supersedes its own board.
        if (isCurrent && !isCurrent()) {
          end(SUPERSEDED);
          return;
        }
        let asked: Promise<void>;
        try {
          asked = ask(game, ticket, bytes);
        } catch (error) {
          asked = Promise.reject(error);
        }
        asked.then(
          () => accept(true),
          (error: unknown) => {
            end({ kind: "refused", error });
            refuse(error);
          },
        );
      },
      drop: (error) => {
        if (error === undefined) {
          end(SUPERSEDED);
          return;
        }
        end({ kind: "refused", error });
        refuse(error);
      },
    };
    read?.then(
      (read) => {
        bytes = read;
        letter.isWaiting = false;
        this.deliverMail();
      },
      (error: unknown) => {
        const at = this.mailbox.indexOf(letter);
        if (at < 0) return;
        this.mailbox.splice(at, 1);
        letter.drop(error);
        this.deliverMail();
      },
    );
    this.mailbox.push(letter);
    this.deliverMail();
    return { ticket, accepted, outcome, broken };
  }

  /** Every board asked for and not yet sent is dropped, unsent. */
  private dropUnsentBoards(): void {
    for (const letter of this.mailbox.filter((letter) => letter.ticket !== undefined)) {
      this.mailbox.splice(this.mailbox.indexOf(letter), 1);
      letter.drop();
    }
  }

  /**
   * Ask for a board for `board`'s page, claimed if it is not yet. A page
   * whose place another has taken asks for nothing: its board would put the
   * next page's away.
   */
  private askForMatchBoard(
    board: MatchBoardKey,
    ask: (game: GameInstance, ticket: number) => Promise<void>,
  ): BoardHandle {
    if (this.disposed) return refusedBoard(new Error("GameRunner is disposed"));
    if (this.retired.has(board)) {
      return {
        ticket: 0,
        accepted: Promise.resolve(false),
        outcome: Promise.resolve(SUPERSEDED),
        broken: never(),
      };
    }
    this.claimBoard(board);
    return this.askForBoard(ask);
  }

  /**
   * Hand the engine what the match did, numbered `index` in its log. The
   * engine plays it on that match's board for the viewer it was shown to,
   * once and in order, whenever that board opens, and on no other board. A
   * page whose place another has taken sends nothing: its board is not
   * coming, and the engine would hold its moves until the next board.
   */
  applyLiveTransition(
    board: MatchBoardKey,
    index: number,
    transition: ObservedTransition,
  ): Promise<void> {
    if (this.retired.has(board)) return Promise.resolve();
    return this.post((game) => game.applyLiveTransition(board.matchId, index, transition));
  }

  /**
   * Send `call` to the engine in the order the page made it: at once if the
   * engine is ready and nothing waits before it, and otherwise after what
   * does, as the engine is made ready.
   */
  private post<T>(call: (game: GameInstance) => Promise<T>): Promise<T> {
    try {
      this.refuseIfDisposed();
    } catch (error) {
      return Promise.reject(error);
    }
    return new Promise<T>((resolve, reject) => {
      this.mailbox.push({
        isWaiting: false,
        send: (game) => {
          try {
            call(game).then(resolve, reject);
          } catch (error) {
            reject(error);
          }
        },
        drop: (error) => reject(error),
      });
      this.deliverMail();
    });
  }

  /** Why there is no engine, for good: this runner starts no other. */
  get engineFailure(): EngineFailure | null {
    return this.failure;
  }

  /** Calls `listener` once {@link engineFailure} is set; the result stops it. */
  readonly onEngineFailure = (listener: () => void): (() => void) => {
    this.failureListeners.add(listener);
    return () => this.failureListeners.delete(listener);
  };

  private engineFailed(
    failure: "crashed" | "unstarted",
    reason: { message: string; stack?: string },
  ): void {
    if (this.failure !== null) return;
    // Without WebGL2 the renderer fails first, in whichever way it does.
    this.failure = probeRendererCapabilities().webgl2 ? failure : "noWebgl2";
    for (const listener of this.failureListeners) listener();
    if (this.failure !== "noWebgl2") reportCrash(`browser.engine_${failure}`, reason);
  }

  /** Send what the mailbox holds, in order, up to a board still being read. */
  private deliverMail(): void {
    const game = this.game;
    if (this.disposed) return;
    if (!game) {
      // An engine that could not be made answers nothing sent after it
      // failed either: what waits for it is refused with its failure.
      const making = this.createGamePromise;
      making?.catch((error: unknown) => {
        if (making === this.createGamePromise) {
          for (const letter of this.mailbox.splice(0)) letter.drop(error);
        }
      });
      return;
    }
    while (this.mailbox.length > 0 && !this.mailbox[0]!.isWaiting) {
      this.mailbox.shift()!.send(game);
    }
  }

  /** Every board asked for before `ticket` ends: `ticket` came first. */
  private supersedeBefore(ticket: number): void {
    for (const [waiting, { settle }] of this.waiting) {
      if (waiting < ticket) settle(SUPERSEDED);
    }
    if (this.opened !== null && this.opened.ticket < ticket) this.opened = null;
  }

  /** The board numbered `ticket` ended as `outcome`, and every one before it. */
  private settleBoard(ticket: number, outcome: BoardOutcome): void {
    this.supersedeBefore(ticket);
    this.waiting.get(ticket)?.settle(outcome);
  }

  /**
   * Open a map for editing, or open a blank board of this size.
   *
   * The board is the engine's own, so a map is drawn on exactly the surface it
   * will be played on. The editor keeps the map; the browser sends commands and
   * reads the board back when it is saved.
   */
  openEditor(map: AwbrnMapDocument): BoardHandle {
    return this.askForBoard((game, ticket) => game.openEditor(map, ticket));
  }

  openBlankEditor(width: number, height: number): BoardHandle {
    return this.askForBoard((game, ticket) => game.openBlankEditor(width, height, ticket));
  }

  /**
   * Ask the editor the page opened as `ticket` to do something. Refused once
   * another board is asked for: it is not for that one.
   */
  sendEditorCommand(command: EditorCommand, ticket: number): Promise<void> {
    return this.post((game) => game.editorCommand(command, ticket));
  }

  /**
   * The map as the editor the page opened as `ticket` now stands, ready to be
   * saved. Refused once another board is asked for.
   */
  readEditorDocument(name: string, author: string, ticket: number): Promise<AwbrnMapDocument> {
    return this.post((game) => game.readEditorDocument(name, author, ticket));
  }

  /**
   * Every brush the editor can load, in one army's colors. Fetched once.
   *
   * It goes to the worker rather than to the board, so the palette is drawn
   * while the first map is still loading.
   */
  async loadEditorPalette(factionCode: string | null): Promise<EditorPalette> {
    const key = factionCode ?? "";
    const held = this.editorPalettes.get(key);
    if (held) return held;

    const palette = this.getWorker()
      .loadEditorPalette(factionCode)
      .catch((error: unknown) => {
        this.editorPalettes.delete(key);
        throw error;
      });
    this.editorPalettes.set(key, palette);
    return palette;
  }

  /**
   * Who is told what the board holds after each edit.
   *
   * A handler that arrives after the board has already reported is given that
   * report straight away, so the screen never waits on an edit to learn what
   * is already on the board.
   */
  setEditorStateHandler(handler: ((state: EditorStateChanged) => void) | undefined): void {
    this.editorStateHandler = handler;
    // A screen that leaves takes its board's report with it.
    if (!handler) this.editorState = undefined;
    if (handler && this.editorState) handler(this.editorState);
  }

  setPlayerDisplayFaction(playerId: number, factionId: number | null): Promise<void> {
    return this.post((game) => game.setPlayerDisplayFaction(playerId, factionId));
  }

  /**
   * Score a hypothetical engagement.
   *
   * It goes to the worker rather than to the game, so it answers whether or not
   * a board has loaded and never waits on one. The worker is the only place the
   * engine lives, and asking the rules from anywhere else would mean a second
   * copy of them in the browser.
   */
  async forecastBattle(request: BattleRequestWire): Promise<BattleForecastResponse> {
    return this.getWorker().forecastBattle(request);
  }

  /** The units, terrain and commanders the rules define. Fetched once. */
  async loadBattleCatalog(): Promise<BattleCatalog> {
    this.battleCatalogPromise ??= this.getWorker()
      .loadBattleCatalog()
      .catch((error) => {
        this.battleCatalogPromise = undefined;
        throw error;
      });
    return this.battleCatalogPromise;
  }

  setLiveCommandHandler(handler: ((command: PlayerCommand) => void) | undefined): void {
    this.liveCommandHandler = handler;
  }

  /**
   * Who is asked when the board asks to end the turn.
   *
   * The board never ends one. It asks, and the page decides whether the
   * question needs putting to the player first.
   */
  setEndTurnRequestHandler(handler: (() => void) | undefined): void {
    this.endTurnRequestHandler = handler;
  }

  /** Loads and installs `window.__awbrnParity`, once. */
  private installParity(): void {
    if (this.parityInstalling) return;
    this.parityInstalling = true;
    void import("./render/parity/parity_global").then(
      ({ installParityGlobal }) => {
        if (!this.disposed) this.uninstallParity = installParityGlobal(this);
      },
      (error: unknown) => console.error("The parity tools failed to load:", error),
    );
  }

  dispose(): void {
    this.disposed = true;
    this.uninstallParity?.();
    this.uninstallParity = undefined;
    this.surfaceVersion += 1;
    this.battleCatalogPromise = undefined;
    this.editorPalettes.clear();
    this.editorStateHandler = undefined;
    this.liveCommandHandler = undefined;
    this.endTurnRequestHandler = undefined;
    this.host.dispose();
    this.motionQuery?.removeEventListener?.("change", this.forwardMotionPreference);
    this.forgetAnimationsChoice?.();
    this.pointerQuery?.removeEventListener?.("change", this.forwardCoarsePointer);
    this.game = undefined;
    // What was not sent is never sent, and what was asked never ends: the
    // worker that would answer is ended.
    this.mailbox.length = 0;
    this.waiting.clear();
    this.boardKey = null;
    this.createGamePromise = undefined;
    this.worker = undefined;
    this.rawWorker?.terminate();
    this.rawWorker = undefined;
  }

  private async ensureGame(
    surfaces: GameSurfaces,
    size: CanvasSize,
    inputConfig: SharedCanvasInputConfig,
    version: number,
  ): Promise<GameInstance> {
    if (this.game) {
      return this.game;
    }

    if (!this.createGamePromise) {
      let making: Promise<GameInstance>;
      try {
        making = this.getWorker().createGame(
          transfer(
            surfaces,
            Object.values(surfaces).filter((value) => typeof value !== "string"),
          ),
          size,
          gameAssetPaths,
          inputConfig,
          proxy((news: BoardNews) => {
            if (version !== this.surfaceVersion) return;
            this.receiveBoardNews(news);
          }),
        );
      } catch (error) {
        // A worker that cannot be started fails the engine as one that
        // cannot be made does.
        making = Promise.reject(error);
      }
      this.createGamePromise = making
        .then(async (game) => {
          // The engine eases the camera itself when it frames a selection, so
          // it holds the preference rather than each call that moves it.
          await game.setReducedMotion(this.motionQuery?.matches ?? false);
          // A finger is known before it touches, so a board opens at a size
          // it can work at and its first touch acts rather than zooming.
          await game.setCoarsePointer(this.pointerQuery?.matches ?? false);
          if (version === this.surfaceVersion) {
            this.game = game;
            this.forgetAnimationsChoice ??= useAnimationsChoice.subscribe(this.forwardStillBoard);
            this.forwardStillBoard();
            this.deliverMail();
          }
          return game;
        })
        .catch((error) => {
          // The failure stays, so what is asked of the engine later is
          // refused with it rather than held for an engine that never comes.
          if (version === this.surfaceVersion) {
            // Nothing will answer what waits for this engine.
            for (const letter of this.mailbox.splice(0)) letter.drop(error);
            this.engineFailed("unstarted", describeThrown(error));
          }
          throw error;
        });
    }

    return this.createGamePromise;
  }

  /**
   * What the worker says of its boards, in the order it happened. Once the
   * engine has taken a board, every board asked for before it has ended
   * without opening; a batch of a board before the one the last was left
   * for is dropped.
   */
  private receiveBoardNews(news: BoardNews): void {
    if ("crashed" in news) {
      // What was asked of it goes unanswered, as the page says it crashed.
      this.rawWorker?.terminate();
      this.engineFailed("crashed", news.crashed);
      return;
    }
    if ("asked" in news) {
      this.supersedeBefore(news.asked);
      return;
    }
    if (news.board < this.floor) return;
    for (const event of news.events) this.handleGameEvent(event);
  }

  private handleGameEvent(event: GameEvent): void {
    switch (event.type) {
      case "NewDay": {
        useGameStore.getState().actions.setCurrentDay(event.day);
        break;
      }
      case "BoardOpened": {
        // Everything the last board said is forgotten, and this one says
        // its own; the editor's report too, which a screen may yet ask for.
        useGameStore.getState().actions.beginBoard({ keepView: event.keepView });
        this.editorState = undefined;
        const waiting = this.waiting.get(event.generation);
        this.settleBoard(event.generation, { kind: "opened" });
        this.opened = waiting ? { ticket: event.generation, breaks: waiting.breaks } : null;
        break;
      }
      case "BoardFailed": {
        // The board asked for never comes, or the one that opened is gone:
        // nothing of it, or of the last, is shown, and why is told to the
        // request that asked for it alone. A board nothing waits on any more
        // fails in the past: what is shown now is another's.
        const opened = this.opened;
        const isOpened = opened !== null && opened.ticket === event.generation;
        if (!isOpened && !this.waiting.has(event.generation)) {
          this.supersedeBefore(event.generation);
          break;
        }
        useGameStore.getState().actions.reset();
        this.editorState = undefined;
        if (isOpened) {
          this.opened = null;
          opened.breaks(event.reason);
        } else {
          this.settleBoard(event.generation, { kind: "failed", reason: event.reason });
        }
        break;
      }
      case "BoardView": {
        useGameStore.getState().actions.setBoardView(event);
        break;
      }
      case "ReplayLoaded": {
        useGameStore.getState().actions.setReplayFog(event.fog);
        break;
      }
      case "AreaStrikesPreviewed": {
        useGameStore.getState().actions.setAreaStrikes(event);
        break;
      }
      case "PlannerSelectionChanged": {
        useGameStore.getState().actions.setPlannerSelection(event.unit ?? null);
        break;
      }
      case "LessonReport": {
        // A board on its way means this is of the last.
        if (this.waiting.size === 0) useGameStore.getState().actions.setLesson(event);
        break;
      }
      case "ReplayViewpointChanged": {
        useGameStore.getState().actions.setReplayViewpoint(event);
        break;
      }
      case "ReplayPositionChanged": {
        useGameStore.getState().actions.setReplayPosition(event);
        break;
      }
      case "PlayerRosterUpdated": {
        useGameStore.getState().actions.setPlayerRoster(event);
        useGameStore.getState().actions.setCurrentDay(event.day);
        break;
      }
      case "ProductionOptionsChanged": {
        useGameStore
          .getState()
          .actions.setProductionOptions(event.site ? { ...event, site: event.site } : null);
        break;
      }
      case "UnitInspectionChanged": {
        const { actions, inspectedUnit } = useGameStore.getState();
        // Escape let go of the unit the readout was reading.
        if (event.steppedBack && inspectedUnit !== null) actions.stepBack(inspectedUnit);
        actions.setInspectedUnit(event.unit ?? null);
        break;
      }
      case "TileHoverChanged": {
        useGameStore.getState().actions.setHoveredTile(event.tile ?? null);
        break;
      }
      case "MoveCommandRequested": {
        this.handleMoveCommandRequest(event);
        break;
      }
      case "UnloadCommandRequested": {
        this.handleUnloadCommandRequest(event);
        break;
      }
      case "DeleteUnitCommandRequested": {
        this.handleDeleteUnitCommandRequest(event);
        break;
      }
      case "AttackPreviewChanged": {
        useGameStore.getState().actions.setAttackPreview(event.preview ?? null);
        break;
      }
      case "TurnReadinessChanged": {
        useGameStore.getState().actions.setTurnReadiness(event);
        break;
      }
      case "EndTurnRequested": {
        this.endTurnRequestHandler?.();
        break;
      }
      case "EditorStateChanged": {
        this.editorState = event;
        this.editorStateHandler?.(event);
        break;
      }
      case "BoardMoment": {
        useGameStore.getState().actions.markMoment(event);
        break;
      }
      case "DestinationRefused": {
        useGameStore.getState().actions.refuse({ x: event.x, y: event.y, reason: event.reason });
        break;
      }
      case "UnitActionsChanged": {
        const { actions } = useGameStore.getState();
        if (event.steppedBack) actions.stepBack(null);
        actions.setUnitActions(event.menu ?? null);
        break;
      }
      default: {
        // Every event the engine sends is read above.
        event satisfies never;
      }
    }
  }

  /**
   * The engine decided; the browser only carries it. The action arrives in the
   * server's own `PostMoveAction` shape, so nothing is reinterpreted here.
   */
  private handleMoveCommandRequest(request: MoveCommandRequested): void {
    if (!this.liveCommandHandler) {
      console.error("GameRunner received a move command without a live command handler");
      return;
    }
    this.liveCommandHandler({
      type: "moveUnit",
      unit_id: request.unitId,
      path: request.path,
      action: request.action,
    });
  }

  private handleUnloadCommandRequest(request: UnloadCommandRequested): void {
    if (!this.liveCommandHandler) {
      console.error("GameRunner received an unload command without a live command handler");
      return;
    }
    this.liveCommandHandler({
      type: "unload",
      transport_id: request.transportId,
      cargo_id: request.cargoId,
      position: request.position,
    });
  }

  private handleDeleteUnitCommandRequest(request: DeleteUnitCommandRequested): void {
    if (!this.liveCommandHandler) {
      console.error("GameRunner received a delete-unit command without a live command handler");
      return;
    }
    this.liveCommandHandler({
      type: "deleteUnit",
      unit_id: request.unitId,
    });
  }

  /** Send the order at this index on the menu the engine last offered. */
  chooseUnitAction(index: number): Promise<void> {
    return this.post((game) => game.chooseUnitAction(index));
  }

  /** Take the selected unit's aim at a target in reach, or fire on it. */
  nameTarget(target: Tile, fires: boolean): Promise<void> {
    return this.post((game) => game.nameTarget(target, fires));
  }

  /**
   * Read an earlier moment of the match instead of playing on it.
   *
   * The board stops taking orders and the live match waits at the edge, so
   * what the viewer is reading is not written over while they read it.
   * Nothing moves until a position arrives through
   * {@link applyReviewState}: only the host can say what an earlier board
   * looked like to this viewer.
   *
   * A reading is one stream of steps, in, shown and out, for the board the
   * page numbered `ticket` (its {@link BoardHandle}'s): the engine takes them
   * in the order sent, on that board alone, and refuses them once another
   * board is asked for, which rejects the step.
   */
  enterBoardReview(board: MatchBoardKey, ticket: number): Promise<void> {
    return this.reviewStep(board, (game) => game.reviewEnter(ticket));
  }

  /**
   * Come back to the match as it stands: the engine plays the moves made
   * while it was read, and puts the newest board it holds on.
   */
  exitBoardReview(board: MatchBoardKey, ticket: number): Promise<void> {
    return this.reviewStep(board, (game) => game.reviewExit(ticket));
  }

  /** Show a position the host answered a review request with, and the tile `at` it, if any. */
  applyReviewState(
    board: MatchBoardKey,
    ticket: number,
    transition: unknown,
    at: { x: number; y: number } | null,
  ): Promise<void> {
    return this.reviewStep(board, (game) => game.reviewShow(ticket, transition, at));
  }

  /** A reading's last step forward: the newest action plays out on the way back to live. */
  landBoardReview(board: MatchBoardKey, ticket: number, transition: unknown): Promise<void> {
    return this.reviewStep(board, (game) => game.reviewLand(ticket, transition));
  }

  /**
   * A step of `board`'s reading. A page whose place another has taken reads
   * nothing back onto the next one's board, and hears nothing of it: it is
   * gone. The engine refuses a step for a board of the page's own that is no
   * longer the one asked for last.
   */
  private reviewStep(
    board: MatchBoardKey,
    step: (game: GameInstance) => Promise<void>,
  ): Promise<void> {
    if (board !== this.boardKey) return Promise.resolve();
    return this.post(step);
  }

  /** Step through the loaded archive by actions. */
  replayStep(delta: number): Promise<void> {
    return this.post((game) => game.replayStep(delta));
  }

  /** Step through the loaded archive by whole turns. */
  replayStepTurn(delta: number): Promise<void> {
    return this.post((game) => game.replayStepTurn(delta));
  }

  /** Stand at one boundary of the loaded archive. */
  replaySeek(index: number): Promise<void> {
    return this.post((game) => game.replaySeek(index));
  }

  /**
   * Stand at one boundary without watching the action that reaches it, even
   * when it is the next one. A dragged scrubber moves this way. It settles
   * once the engine has drawn the frame that shows it.
   */
  replayJump(index: number): Promise<void> {
    return this.post((game) => game.replayJump(index));
  }

  /** Stand at the end of the loaded archive. */
  replaySeekEnd(): Promise<void> {
    return this.post((game) => game.replaySeekEnd());
  }

  /** Start or stop the loaded archive playing itself. */
  replaySetPlaying(playing: boolean): Promise<void> {
    return this.post((game) => game.replaySetPlaying(playing));
  }

  /** Set how fast the archive's moves go: 1, 2 or 4 times a unit's own pace. */
  replaySetSpeed(speed: ReplaySpeed): Promise<void> {
    return this.post((game) => game.replaySetSpeed(speed));
  }

  /**
   * Step `steps` zoom stops in (positive) or out (negative), keeping the board
   * under `anchor` still. The engine owns the stops: each draws a map pixel on
   * a whole number of device pixels, from the fit scale to the maximum
   * {@link BoardView} reports. The anchor is in canvas CSS pixels and defaults
   * to the middle of the canvas.
   */
  zoomStep(steps: number, anchor?: CanvasPoint): Promise<void> {
    return this.post((game) => game.zoomStep(steps, anchor));
  }

  /** Show the whole map. {@link restoreView} goes back to the view this left. */
  fitBoard(): Promise<void> {
    return this.post((game) => game.fitBoard());
  }

  /**
   * Show the map at exactly `scale`. The first time, as a board opens, the
   * view frames what the engine opens on, such as the player's army; after
   * that only the scale changes and the view keeps its center.
   */
  openView(scale: number): Promise<void> {
    return this.post((game) => game.openView(scale));
  }

  /**
   * Say how many CSS pixels of the canvas's foot the page covers, such as a
   * phone's orders risen over the board, and 0 once nothing does. While
   * covered, the board keeps the destination being ordered, and what it
   * fires on, in view above the cover.
   */
  setBoardCover(bottom: number): Promise<void> {
    return this.post((game) => game.setBoardCover(bottom));
  }

  /** Go back to the view the last {@link fitBoard} left. */
  restoreView(): Promise<void> {
    return this.post((game) => game.restoreView());
  }

  /** Slide the view to `tile` at the same scale, or jump under `prefers-reduced-motion`. */
  centerOn(tile: Tile): Promise<void> {
    return this.post((game) => game.centerOn(tile));
  }

  /**
   * Let go of the destination menu: a step back, or out of it altogether.
   * Settles true when the engine kept the orders open.
   */
  dismissUnitAction(how: Dismissal): Promise<boolean> {
    return this.post((game) => game.dismissUnitAction(how));
  }

  /** Say which order the menu's caret is on, so an Unload row lights its tiles. */
  highlightUnitAction(index: number | null): Promise<void> {
    return this.post((game) => game.highlightUnitAction(index));
  }

  /**
   * Put the board back after the server refused the command that was sent, so
   * the player adjusts and retries rather than starting the move again.
   */
  rejectPendingCommand(): Promise<void> {
    return this.post((game) => game.rejectPendingCommand());
  }

  /**
   * The renderer asked for: Pixi, Bevy, or both to compare. A checkout built
   * without Bevy's renderer draws with Pixi whatever this says, and the worker
   * warns as it loads.
   */
  get renderer(): RendererMode {
    return this.rendererMode();
  }

  /**
   * Frame stepping and frame timings in the worker, for tools that drive the
   * page: `__awbrnParity`, or a debugging API of one's own.
   */
  async debug(): Promise<GameDebug> {
    const tools = this.toolsOf(await this.requireGame());
    return (tools.debug ??= forgetOnFailure(tools, "debug", tools.game.debug()));
  }

  /**
   * Comparing Bevy's frames with Pixi's, when both draw
   * (`?renderer=compare`); null when only one renderer draws.
   */
  async parityControl(): Promise<GameParity | null> {
    const tools = this.toolsOf(await this.requireGame());
    return (tools.parity ??= forgetOnFailure(tools, "parity", tools.game.parity()));
  }

  private isBoardStill(): boolean {
    return !boardAnimates(this.motionQuery?.matches ?? false);
  }

  /** The tools asked of `game` so far; a game a renewed canvas makes asks again. */
  private toolsOf(game: GameInstance): GameTools {
    let tools = this.gameTools.get(game);
    if (!tools) this.gameTools.set(game, (tools = { game }));
    return tools;
  }

  private async requireGame(): Promise<GameInstance> {
    this.refuseIfDisposed();
    if (this.game) {
      return this.game;
    }

    if (this.createGamePromise) {
      return this.createGamePromise;
    }

    throw new Error("GameRunner is not initialized yet.");
  }

  /**
   * Which renderer draws the board, read once per runner from `?renderer=`,
   * the stored choice and what the browser can draw.
   */
  private rendererMode(): RendererMode {
    if (!this.mode) {
      const wanted = chooseRendererMode();
      // Comparing needs the page's view of the two canvases.
      this.mode = wanted === "compare" && !this.options.compareView ? "pixi" : wanted;
    }
    return this.mode;
  }

  private getWorker(): GameWorker {
    this.refuseIfDisposed();
    if (!this.worker) {
      this.rawWorker = spawnWorker();
      // A worker whose script did not load answers nothing.
      this.rawWorker.addEventListener("error", (event) => {
        if (!this.game) this.engineFailed("unstarted", { message: event.message ?? "" });
      });
      this.worker = wrap<GameWorker>(this.rawWorker);
      // First, so the worker loads the build that renderer draws with before
      // anything asks it for the engine.
      void this.worker.selectBuild(engineBuildFor(this.rendererMode())).catch((error: unknown) => {
        console.error("GameRunner failed to load the engine:", error);
      });
    }

    return this.worker;
  }

  /**
   * A disposed runner is done: one asked for its engine afterwards, by a page
   * that held on to it across an await, is refused rather than starting a
   * worker nothing would end.
   */
  private refuseIfDisposed(): void {
    if (this.disposed) throw new Error("GameRunner is disposed");
  }
}

const spawnWorker = createClientOnlyFn(spawnGameWorker);

function ignore(): void {}

/** A board the runner refused before numbering it. */
function refusedBoard(error: Error): BoardHandle {
  const accepted = Promise.reject(error);
  accepted.catch(ignore);
  return {
    ticket: 0,
    accepted,
    outcome: Promise.resolve({ kind: "refused", error }),
    broken: never(),
  };
}

/**
 * The bytes of an archive read from a file, read on the page so that the
 * board takes its place in the mailbox as it is asked for.
 */
async function replayBytes(source: File | FileSystemFileHandle): Promise<Uint8Array> {
  const file = source instanceof File ? source : await source.getFile();
  return new Uint8Array(await file.arrayBuffer());
}
