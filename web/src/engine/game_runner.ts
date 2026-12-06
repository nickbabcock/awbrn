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
  EndTurnRequested,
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
import type { CanvasPoint, GameSurfaces, PlannerLuck } from "./worker_module";
import { chooseRendererMode, engineBuildFor } from "./render/choose_renderer";
import { lazyCompanion } from "./render/compare/lazy_companion";
import type { CompareView } from "./render/compare/lazy_companion";
import type { RendererMode } from "./render/renderer_mode";
import { gameAssetPaths } from "./asset_manifest";
import { useGameStore } from "./store";
import type { GameWorker } from "./worker_types";
import { spawnGameWorker } from "./spawn_worker";

type GameInstance = Awaited<ReturnType<GameWorker["createGame"]>>;

/** Frame stepping and frame timings in the worker, for tools that drive the page. */
export type GameDebug = Awaited<ReturnType<GameInstance["debug"]>>;

/** The comparisons of a game that draws with both renderers. */
export type GameParity = NonNullable<Awaited<ReturnType<GameInstance["parity"]>>>;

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
    ? window.matchMedia("(prefers-reduced-motion: reduce)")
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
}

/**
 * One match page's hold on the board: made once per page, for its match. A
 * board is loaded for one, and takes moves and read-back positions only from
 * it, so a page that has gone takes nothing onto the next one's board, even
 * the board of the same match opened again.
 */
export interface MatchBoardKey {
  readonly matchId: string;
}

/** A board's failure is no longer news: another is asked for, or another page's. */
function forgetBoardFailure(): void {
  if (useGameStore.getState().boardFailure !== null) {
    useGameStore.getState().actions.forgetBoardFailure();
  }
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
   * The boards sent to the engine and not refused, oldest first, from the
   * newest one it has taken on. The page hears the last of them, and holds
   * back what a board before it says while a later one is asked for
   * (`unheard`); what a board no longer standing says is dropped. One
   * refused leaves the board before it to be heard again, with what it said
   * while the refused one was asked for.
   */
  private standing: number[] = [0];
  /**
   * What each board still standing said while a board after it was asked for
   * and neither taken on nor refused yet, by its number: heard if the boards
   * after it are all refused, so its opening or failure is not lost, and
   * dropped once one of them is taken on.
   */
  private readonly unheard = new Map<number, GameEvent[][]>();
  /**
   * The page the board was last loaded for. The runner outlives a match page,
   * and a page going away can still be answered: a move, or a position it
   * read back, that lands after the next page's board has begun. Only what
   * that page sends is put on its board.
   */
  private boardKey: MatchBoardKey | null = null;
  /**
   * Live updates held for the page's next board, rather than put on the
   * board it replaces: `boards` are the numbers of those sent for the page
   * since, any of which may be the one that opens, as one sent again is
   * refused or a board asked for after it is taken on. Null once that board
   * has opened, when an update goes to the engine as it comes.
   */
  private heldLive: { boards: number[]; transitions: ObservedTransition[] } | null = null;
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
  private endTurnRequestHandler: ((request: EndTurnRequested) => void) | undefined;
  private rawWorker: Worker | undefined;
  private surfaceVersion = 0;
  private disposed = false;
  private mode: RendererMode | undefined;
  private worker: GameWorker | undefined;
  private readonly motionQuery = reducedMotionQuery();
  private readonly forwardMotionPreference = (event: MediaQueryListEvent) => {
    void this.game?.setReducedMotion(event.matches);
  };
  private readonly pointerQuery = coarsePointerQuery();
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
   * Put an archive on the board.
   *
   * `isCurrent` is asked again once the game is ready, because the wait for it
   * is long enough for the page to have moved on. One runner serves every
   * match a viewer walks through, so an archive that arrives after the viewer
   * has left would be loaded over the one they are reading now.
   */
  async loadReplay(
    source: File | FileSystemFileHandle | Uint8Array,
    isCurrent?: () => boolean,
  ): Promise<void> {
    const game = await this.requireGame();
    if (isCurrent && !isCurrent()) return;
    await this.askForBoard((generation) => game.newReplay(source, generation));
  }

  /**
   * A match's map as a smallmap, as a PNG, drawn as its board draws it: each
   * seat's holdings in the army it sat in. No board is needed.
   */
  async drawSeatedSmallMap(map: AwbrnMapDocument, players: MatchPlayers): Promise<Blob> {
    return this.getWorker().drawSeatedSmallMap(map, players);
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
  async loadMovePlanner(data: Uint8Array, setup: MovePlannerSetup): Promise<void> {
    const game = await this.requireGame();
    await this.askForBoard((generation) => game.loadMovePlanner(data, setup, generation));
  }

  /**
   * Give an order on the planner board for the army whose turn it is. The
   * engine runs it, and puts the board's selection back if the rules refuse
   * it.
   */
  async plannerOrder(command: PlayerCommand): Promise<void> {
    const game = await this.requireGame();
    await game.plannerOrder(command);
  }

  /** Change the planner board. The engine reports the result as new strikes. */
  async editPlanner(
    edit:
      | { type: "undo" }
      | { type: "redo" }
      | { type: "reset" }
      | { type: "setHp"; unitId: number; hp: number }
      | { type: "delete"; unitId: number },
  ): Promise<void> {
    const game = await this.requireGame();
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
  }

  /**
   * Preview the super power strikes of `playerId` on the planner board, on
   * every army's turn, or preview no strikes.
   */
  async setPlannerPreviewedPlayer(playerId: number | null): Promise<void> {
    const game = await this.requireGame();
    await game.plannerSetPreviewedPlayer(playerId);
  }

  /**
   * Show each unit's HP after all planned strikes on the planner board, or
   * show its current HP again.
   */
  async setPlannerAfterStrikes(on: boolean): Promise<void> {
    const game = await this.requireGame();
    await game.plannerSetAfterStrikes(on);
  }

  /** Set where each luck roll of a planner attack lands in its range. */
  async setPlannerLuck(luck: PlannerLuck): Promise<void> {
    const game = await this.requireGame();
    await game.plannerSetLuck(luck);
  }

  /**
   * Watch a loaded archive through one seat's eyes, or through none.
   *
   * `playerId` is the seat and `followsActivePlayer` puts the view on whoever
   * holds the turn. What each seat could see is already held beside the board,
   * so a change here re-selects a projection rather than replaying anything.
   */
  async setReplayViewpoint(playerId: number | null, followsActivePlayer: boolean): Promise<void> {
    const game = await this.requireGame();
    await game.setReplayViewpoint(playerId, followsActivePlayer);
  }

  async loadMapPreview(mapId: number): Promise<void> {
    const game = await this.requireGame();
    await this.askForBoard((generation) => game.loadMapPreview(mapId, generation));
  }

  /**
   * Load a match's map with no board behind it, each seat's holdings in the
   * army `players` say it sat in, as a live board draws them. `isUnseen` draws
   * it wholly in fog: somebody watching a fogged match sees no tile of it. Its
   * opening units go with it, as the seats' armies are read from them too, and
   * a board with nothing behind it draws none.
   */
  async loadMatchMap(
    board: MatchBoardKey,
    map: AwbrnMapDocument,
    players: MatchPlayers,
    isUnseen = false,
  ): Promise<void> {
    await this.askForMatchBoard(board, (game, generation) =>
      game.loadMatchMap(map, players, isUnseen, generation),
    );
  }

  /**
   * Load a live match. `keepView` is for the board already shown, sent again
   * as after a reconnect: the view stays as the player left it.
   */
  async loadLiveMatch(
    board: MatchBoardKey,
    map: AwbrnMapDocument,
    players: MatchPlayers,
    observation: unknown,
    keepView = false,
  ): Promise<void> {
    await this.askForMatchBoard(board, (game, generation) =>
      game.loadLiveMatch(map, players, observation, keepView, generation),
    );
  }

  /**
   * Take the board for a match page as it opens, before its connection has
   * sent anything. What another page sent is dropped, and the moves this
   * page is sent wait for its board. A page for another match starts from an
   * empty store, and the engine puts the last match's board away: until this
   * page's board comes, which may be never, the page shows none, rather than
   * the last match's units, sight, day and funds under its own name.
   */
  claimBoard(board: MatchBoardKey): void {
    if (board === this.boardKey) return;
    // A failure said of a board asked for before is not this page's.
    forgetBoardFailure();
    const previous = this.boardKey;
    this.boardKey = board;
    this.holdLive();
    if (previous !== null && previous.matchId === board.matchId) return;
    useGameStore.getState().actions.reset();
    const game = this.game;
    if (!game) return;
    // What the engine says of the last match's board is dropped from here.
    this.askForBoard((generation) => game.leaveMatchBoard(generation)).catch((error: unknown) => {
      console.error("The last match's board could not be put away:", error);
    });
  }

  /**
   * `board`'s page has been sent its board, which it loads once React has
   * drawn it. What the page is sent from now on comes after that board and
   * waits for it, rather than going on the board it replaces and being
   * overwritten by it: after a reconnect, the match's own word, such as a
   * clock that ran out while the page was away, follows its board at once.
   * What it was sent before, and holds still, is of the connection the board
   * replaces, and goes.
   */
  expectBaseline(board: MatchBoardKey): void {
    if (board === this.boardKey) this.holdLive();
  }

  /** Hold the page's live updates for its next board, dropping any held before. */
  private holdLive(): void {
    this.heldLive = { boards: [], transitions: [] };
  }

  /**
   * Ask the engine for a board, numbered as the next counted. From then the
   * page hears that board and holds back what the one before it says;
   * refused, the newest board still standing is heard again, with what it
   * said meanwhile.
   */
  private askForBoard(ask: (generation: number) => Promise<void>): Promise<void> {
    return this.send(++this.counted, ask);
  }

  private async send(
    generation: number,
    ask: (generation: number) => Promise<void>,
  ): Promise<void> {
    this.standing.push(generation);
    // From here the page hears this board, so a failure said of one asked
    // for before it is no longer news.
    forgetBoardFailure();
    try {
      await ask(generation);
    } catch (error) {
      const heard = this.standing.at(-1);
      this.standing = this.standing.filter((standing) => standing !== generation);
      this.unheard.delete(generation);
      const again = this.standing.at(-1);
      if (again !== undefined && again !== heard) this.hearUnheard(again);
      throw error;
    }
    // Taken on: no board asked for before it is heard again.
    this.standing = this.standing.filter((standing) => standing >= generation);
    for (const board of this.unheard.keys()) {
      if (board < generation) this.unheard.delete(board);
    }
  }

  /** The board heard again says, in order, what it said while it was not. */
  private hearUnheard(generation: number): void {
    const said = this.unheard.get(generation) ?? [];
    this.unheard.delete(generation);
    for (const events of said) {
      for (const event of events) this.handleGameEvent(event);
    }
  }

  /**
   * Ask for a board for `board`'s page, claimed if it is not yet. Its number
   * is counted at once; another board asked for while the engine is made
   * ready supersedes it, as does a page that claims the runner meanwhile,
   * and it is not sent.
   */
  private async askForMatchBoard(
    board: MatchBoardKey,
    ask: (game: GameInstance, generation: number) => Promise<void>,
  ): Promise<void> {
    this.claimBoard(board);
    const generation = ++this.counted;
    // What the page is sent while its board loads waits for it, as it waits
    // for a board its page was told is coming.
    const held = (this.heldLive ??= { boards: [], transitions: [] });
    const game = await this.requireGame();
    // Superseded by another board asked for, or by a page that has taken
    // this one's place, which a board of its own is coming for.
    if (generation !== this.counted || this.boardKey !== board) return;
    // Held for this board too, unless the page has since been told another
    // board is coming, which what it holds now waits for. One sent before it
    // for the same hold still takes what is held if it opens, as when this
    // one is refused.
    if (this.heldLive === held) held.boards.push(generation);
    await this.send(generation, (generation) => ask(game, generation));
  }

  /**
   * Put what the match did on its board. One sent before the board is in
   * place waits for it; one from a page that has gone is dropped.
   */
  async applyLiveTransition(board: MatchBoardKey, transition: ObservedTransition): Promise<void> {
    if (board !== this.boardKey) return;
    if (this.heldLive) {
      this.heldLive.transitions.push(transition);
      return;
    }
    const game = await this.requireGame();
    await game.applyLiveTransition(transition);
  }

  /**
   * A board opened: what its page held for it goes on it, in the order the
   * page was sent it, ahead of anything sent after.
   */
  private releaseHeldLive(generation: number): void {
    const held = this.heldLive;
    const game = this.game;
    if (!held || !game || !held.boards.includes(generation)) return;
    this.heldLive = null;
    for (const transition of held.transitions) {
      game.applyLiveTransition(transition).catch((error: unknown) => {
        console.error("A move held for the board could not be put on it:", error);
      });
    }
  }

  /**
   * Open a map for editing, or open a blank board of this size.
   *
   * The board is the engine's own, so a map is drawn on exactly the surface it
   * will be played on. The editor keeps the map; the browser sends commands and
   * reads the board back when it is saved.
   */
  async openEditor(map: AwbrnMapDocument): Promise<void> {
    const game = await this.requireGame();
    await this.askForBoard((generation) => game.openEditor(map, generation));
  }

  async openBlankEditor(width: number, height: number): Promise<void> {
    const game = await this.requireGame();
    await this.askForBoard((generation) => game.openBlankEditor(width, height, generation));
  }

  async sendEditorCommand(command: EditorCommand): Promise<void> {
    const game = await this.requireGame();
    await game.editorCommand(command);
  }

  /** The map as the board now stands, ready to be saved. */
  async readEditorDocument(name: string, author: string): Promise<AwbrnMapDocument> {
    const game = await this.requireGame();
    return game.readEditorDocument(name, author);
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

  async setPlayerDisplayFaction(playerId: number, factionId: number | null): Promise<void> {
    const game = await this.requireGame();
    await game.setPlayerDisplayFaction(playerId, factionId);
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
  setEndTurnRequestHandler(handler: ((request: EndTurnRequested) => void) | undefined): void {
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
    this.pointerQuery?.removeEventListener?.("change", this.forwardCoarsePointer);
    this.game = undefined;
    this.heldLive = null;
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
      this.createGamePromise = this.getWorker()
        .createGame(
          transfer(
            surfaces,
            Object.values(surfaces).filter((value) => typeof value !== "string"),
          ),
          size,
          gameAssetPaths,
          inputConfig,
          proxy((generation: number, events: GameEvent[]) => {
            if (version !== this.surfaceVersion) return;
            this.receiveGameEvents(generation, events);
          }),
        )
        .then(async (game) => {
          // The engine eases the camera itself when it frames a selection, so
          // it holds the preference rather than each call that moves it.
          await game.setReducedMotion(this.motionQuery?.matches ?? false);
          // A finger is known before it touches, so a board opens at a size
          // it can work at and its first touch acts rather than zooming.
          await game.setCoarsePointer(this.pointerQuery?.matches ?? false);
          if (version === this.surfaceVersion) this.game = game;
          return game;
        })
        .catch((error) => {
          if (version === this.surfaceVersion) this.createGamePromise = undefined;
          throw error;
        });
    }

    return this.createGamePromise;
  }

  private receiveGameEvents(generation: number, events: GameEvent[]): void {
    if (generation < (this.standing.at(-1) ?? 0)) {
      // Said of a board before the one the page hears: kept while a board
      // after it may yet be refused, and otherwise on its way out.
      if (this.standing.includes(generation)) {
        const said = this.unheard.get(generation);
        if (said) said.push(events);
        else this.unheard.set(generation, [events]);
      }
      return;
    }
    for (const event of events) this.handleGameEvent(event);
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
        this.releaseHeldLive(event.generation);
        break;
      }
      case "BoardFailed": {
        // The board asked for never comes: nothing of the last is shown.
        // Moves a match page holds stay held for its own board, which is
        // handed to the engine whole and so never fails.
        useGameStore.getState().actions.failBoard(event.reason);
        this.editorState = undefined;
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
          .actions.setProductionOptions(event.site === undefined ? null : event);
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
        useGameStore.getState().actions.setAttackPreview(event.aim ?? null);
        break;
      }
      case "TurnReadinessChanged": {
        useGameStore.getState().actions.setTurnReadiness(event);
        break;
      }
      case "EndTurnRequested": {
        this.endTurnRequestHandler?.(event);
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
  async chooseUnitAction(index: number): Promise<void> {
    const game = await this.requireGame();
    await game.chooseUnitAction(index);
  }

  /**
   * Read an earlier moment of the match instead of playing on it.
   *
   * The board stops taking orders and the live match waits at the edge, so
   * what the viewer is reading is not written over while they read it.
   * Nothing moves until a position arrives through
   * {@link applyReviewState}: only the host can say what an earlier board
   * looked like to this viewer.
   */
  async enterBoardReview(board: MatchBoardKey): Promise<void> {
    if (board !== this.boardKey) return;
    const game = await this.requireGame();
    await game.enterBoardReview();
  }

  /** Come back to the match as it stands, catching up on what it did. */
  async exitBoardReview(board: MatchBoardKey): Promise<void> {
    if (board !== this.boardKey) return;
    const game = await this.requireGame();
    await game.exitBoardReview();
  }

  /**
   * Show a position the host answered a review request with, if it is for
   * the page the board is.
   */
  async applyReviewState(board: MatchBoardKey, transition: unknown): Promise<void> {
    if (board !== this.boardKey) return;
    const game = await this.requireGame();
    await game.applyReviewState(transition);
  }

  /** Step through the loaded archive by actions. */
  async replayStep(delta: number): Promise<void> {
    const game = await this.requireGame();
    await game.replayStep(delta);
  }

  /** Step through the loaded archive by whole turns. */
  async replayStepTurn(delta: number): Promise<void> {
    const game = await this.requireGame();
    await game.replayStepTurn(delta);
  }

  /** Stand at one boundary of the loaded archive. */
  async replaySeek(index: number): Promise<void> {
    const game = await this.requireGame();
    await game.replaySeek(index);
  }

  /**
   * Stand at one boundary without watching the action that reaches it, even
   * when it is the next one. A dragged scrubber moves this way. It settles
   * once the engine has drawn the frame that shows it.
   */
  async replayJump(index: number): Promise<void> {
    const game = await this.requireGame();
    await game.replayJump(index);
  }

  /** Stand at the end of the loaded archive. */
  async replaySeekEnd(): Promise<void> {
    const game = await this.requireGame();
    await game.replaySeekEnd();
  }

  /** Start or stop the loaded archive playing itself. */
  async replaySetPlaying(playing: boolean): Promise<void> {
    const game = await this.requireGame();
    await game.replaySetPlaying(playing);
  }

  /** Set how fast the archive's moves go: 1, 2 or 4 times a unit's own pace. */
  async replaySetSpeed(speed: ReplaySpeed): Promise<void> {
    const game = await this.requireGame();
    await game.replaySetSpeed(speed);
  }

  /**
   * Step `steps` zoom stops in (positive) or out (negative), keeping the board
   * under `anchor` still. The engine owns the stops: each draws a map pixel on
   * a whole number of device pixels, from the fit scale to the maximum
   * {@link BoardView} reports. The anchor is in canvas CSS pixels and defaults
   * to the middle of the canvas.
   */
  async zoomStep(steps: number, anchor?: CanvasPoint): Promise<void> {
    const game = await this.requireGame();
    await game.zoomStep(steps, anchor);
  }

  /** Show the whole map. {@link restoreView} goes back to the view this left. */
  async fitBoard(): Promise<void> {
    const game = await this.requireGame();
    await game.fitBoard();
  }

  /**
   * Show the map at exactly `scale`. The first time, as a board opens, the
   * view frames what the engine opens on, such as the player's army; after
   * that only the scale changes and the view keeps its center.
   */
  async openView(scale: number): Promise<void> {
    const game = await this.requireGame();
    await game.openView(scale);
  }

  /**
   * Say how many CSS pixels of the canvas's foot the page covers, such as a
   * phone's orders risen over the board, and 0 once nothing does. While
   * covered, the board keeps the destination being ordered, and what it
   * fires on, in view above the cover.
   */
  async setBoardCover(bottom: number): Promise<void> {
    const game = await this.requireGame();
    await game.setBoardCover(bottom);
  }

  /** Go back to the view the last {@link fitBoard} left. */
  async restoreView(): Promise<void> {
    const game = await this.requireGame();
    await game.restoreView();
  }

  /**
   * Move the view to `tile` at the same scale, sliding there unless `ease` is
   * false. Under `prefers-reduced-motion` the engine always jumps.
   */
  async centerOn(tile: Tile, ease = true): Promise<void> {
    const game = await this.requireGame();
    await game.centerOn(tile, ease);
  }

  /**
   * Let go of the destination menu: a step back, or out of it altogether.
   * Settles true when the engine kept the orders open.
   */
  async dismissUnitAction(how: Dismissal): Promise<boolean> {
    const game = await this.requireGame();
    return await game.dismissUnitAction(how);
  }

  /** Say which order the menu's caret is on, so an Unload row lights its tiles. */
  async highlightUnitAction(index: number | null): Promise<void> {
    const game = await this.requireGame();
    await game.highlightUnitAction(index);
  }

  /**
   * Put the board back after the server refused the command that was sent, so
   * the player adjusts and retries rather than starting the move again.
   */
  async rejectPendingCommand(): Promise<void> {
    const game = await this.requireGame();
    await game.rejectPendingCommand();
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
