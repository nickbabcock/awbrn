import type {
  BattleCatalog,
  BattleForecastResponse,
  BattleRequestWire,
  BevyApp,
  CanvasDisplay,
  CanvasSize,
  Dismissal,
  EditorCommand,
  EditorPalette,
  LessonSetup,
  LiveFeedReport,
  MatchPlayers,
  MovePlannerSetup,
  MovePlannerSummary,
  ReplaySpeed,
  TextureKey,
  Tile,
} from "#/wasm/awbrn_wasm.js";
import type { ObservedTransition } from "#/wasm/awbrn_server.js";
import type { PlayerCommand } from "#/matches/match_protocol.ts";
import { describeThrown } from "#/crash_report.ts";
import { boardCommands } from "./board_commands.ts";
import { EventPost, type BoardNews } from "./event_post.ts";
import { resolveGameAssets } from "./resolve_game_assets";
import { proxy } from "comlink";
import type { ProxyMarked } from "comlink";
import type { AwbrnMapDocument } from "#/maps/map_document.ts";
import {
  SharedCanvasEventAction,
  SharedCanvasEventType,
  SharedCanvasInputReader,
  SharedCanvasPointerKind,
  SharedCanvasWheelDeltaMode,
  type SharedCanvasInputConfig,
} from "#/canvas_courier/index.ts";
import { assertNodeLayout } from "./render/draw_list/protocol.ts";
import { engine, selectBuild as selectEngineBuild } from "./render/engine_loader.ts";
import type { EngineBuild } from "./render/engine_loader.ts";
import { FrameLoop } from "./render/frame_loop.ts";
import type { FrameTimingSummary } from "./render/frame_timings.ts";
import type { ParityControl } from "./render/parity/control.ts";
import { PixiBackend } from "./render/pixi/backend.ts";
import { loadSheets, settleSheets } from "./render/pixi/sheet_loader.ts";

/** Where each luck roll of a planner attack lands in its range. */
export type PlannerLuck = "low" | "average" | "high";

/** A position to open a lesson on, with the ground a map document draws. */
export type Lesson = Omit<LessonSetup, "map"> & { map: AwbrnMapDocument };

/** A point on the board canvas, in CSS pixels from its top-left corner. */
export interface CanvasPoint {
  x: number;
  y: number;
}

/**
 * The game in the worker. A command settles once the engine has taken it:
 * after the update that read it, with the page told what that update said.
 * One that draws at once settles after that frame; a load settles once the
 * board is asked for, and is refused for a `generation` not newer than every
 * board asked for before. As the engine takes it the page is told so, in
 * order with the events (see {@link EventPost}), and the board says the
 * load's `generation` back as it opens (a `BoardOpened` event), with every
 * event of it; a match's moves and the page's preferences settle as they
 * are handed over. A paused or hidden
 * board takes no update, so its commands wait for one, and a board whose
 * canvas is detached holds them until a canvas is attached again. A command
 * still waiting when its runner is disposed, as when the viewer goes to a
 * page with no board, never settles: the worker is ended, and nothing
 * answers the calls it held.
 */
export interface GameInstance {
  newReplay: (bytes: Uint8Array, generation: number) => Promise<void>;
  loadMovePlanner: (data: Uint8Array, setup: MovePlannerSetup, generation: number) => Promise<void>;
  plannerOrder: (command: PlayerCommand) => Promise<void>;
  plannerSetPreviewedPlayer: (playerId: number | null) => Promise<void>;
  plannerUndo: () => Promise<void>;
  plannerRedo: () => Promise<void>;
  plannerReset: () => Promise<void>;
  plannerSetHp: (unitId: number, hp: number) => Promise<void>;
  plannerDeleteUnit: (unitId: number) => Promise<void>;
  plannerSetAfterStrikes: (on: boolean) => Promise<void>;
  plannerSetLuck: (luck: PlannerLuck) => Promise<void>;
  setReplayViewpoint: (playerId: number | null, followsActivePlayer: boolean) => Promise<void>;
  loadMapPreview: (mapId: number, generation: number) => Promise<void>;
  leaveMatchBoard: (generation: number) => Promise<void>;
  loadMatchMap: (
    map: AwbrnMapDocument,
    players: MatchPlayers,
    isUnseen: boolean,
    generation: number,
  ) => Promise<void>;
  loadLiveMatch: (
    map: AwbrnMapDocument,
    players: MatchPlayers,
    observation: unknown,
    matchId: string,
    index: number,
    keepView: boolean,
    generation: number,
  ) => Promise<void>;
  /**
   * Hand over `matchId`'s action numbered `index`, which the engine plays on
   * that match's board for the viewer it was shown to, once, in order.
   */
  applyLiveTransition: (
    matchId: string,
    index: number,
    transition: ObservedTransition,
  ) => Promise<void>;
  loadLesson: (lesson: Lesson, generation: number) => Promise<void>;
  returnLesson: (position: number, generation: number) => Promise<void>;
  lessonOrder: (command: PlayerCommand) => Promise<void>;
  lessonPlay: (order: PlayerCommand) => Promise<void>;
  lessonPlayCpu: () => Promise<void>;
  setPlayerDisplayFaction: (playerId: number, factionId: number | null) => Promise<void>;
  chooseUnitAction: (index: number) => Promise<void>;
  /** Take the selected unit's aim at a target in reach, or fire on it. */
  nameTarget: (target: Tile, fires: boolean) => Promise<void>;
  /**
   * Let go of the orders. Settles true when the engine kept them open: the
   * page may show again orders it put away at once.
   */
  dismissUnitAction: (how: Dismissal) => Promise<boolean>;
  highlightUnitAction: (index: number | null) => Promise<void>;
  rejectPendingCommand: () => Promise<void>;
  /** The steps of a reading of the board the page numbered `ticket`, in order. */
  reviewEnter: (ticket: number) => Promise<void>;
  reviewShow: (
    ticket: number,
    transition: unknown,
    at: { x: number; y: number } | null,
  ) => Promise<void>;
  /** The last step forward of a reading, played out, and then the board back to play. */
  reviewLand: (ticket: number, transition: unknown) => Promise<void>;
  reviewExit: (ticket: number) => Promise<void>;
  replayStep: (delta: number) => Promise<void>;
  replayStepTurn: (delta: number) => Promise<void>;
  replaySeek: (index: number) => Promise<void>;
  replayJump: (index: number) => Promise<void>;
  replaySeekEnd: () => Promise<void>;
  replaySetPlaying: (playing: boolean) => Promise<void>;
  replaySetSpeed: (speed: ReplaySpeed) => Promise<void>;
  zoomStep: (steps: number, anchor?: CanvasPoint) => Promise<void>;
  fitBoard: () => Promise<void>;
  restoreView: () => Promise<void>;
  openView: (scale: number) => Promise<void>;
  centerOn: (tile: Tile) => Promise<void>;
  setReducedMotion: (reduced: boolean) => Promise<void>;
  setStillBoard: (still: boolean) => Promise<void>;
  setCoarsePointer: (coarse: boolean) => Promise<void>;
  setBoardCover: (bottom: number) => Promise<void>;
  openEditor: (map: AwbrnMapDocument, generation: number) => Promise<void>;
  openBlankEditor: (width: number, height: number, generation: number) => Promise<void>;
  editorCommand: (command: EditorCommand, ticket: number) => Promise<void>;
  readEditorDocument: (name: string, author: string, ticket: number) => Promise<AwbrnMapDocument>;
  /**
   * Frame stepping and frame timings, for tools that drive the page rather
   * than for the page: the same handle each call, which a caller keeps.
   */
  debug: () => Promise<DebugTools & ProxyMarked>;
  /**
   * Comparing Bevy's frames with Pixi's, when both draw
   * (`?renderer=compare`); null when only one renderer draws.
   */
  parity: () => Promise<(ParityControl & ProxyMarked) | null>;
}

/** Frame stepping and frame timings, for looking at frames closely. */
export interface DebugTools {
  /**
   * Pauses, fixes the frame time (a 60th of a second unless given), and draws
   * `count` frames, one per animation frame, each moving the clock on by it.
   * Any other frame drawn while paused, such as a jump's, moves it on by the
   * same, until `resume`.
   */
  stepFrames(count: number, options?: { frameTime?: number }): Promise<void>;
  /** Runs again, on the real clock, after `stepFrames`. */
  resume(): Promise<void>;
  /** How long recent frames took to update and to draw. */
  timings(): Promise<FrameTimingSummary>;
  /**
   * Where the live board stands: being read or not, the action the live
   * board in play stands at, and the moves held for each match and viewer.
   */
  liveFeed(): Promise<LiveFeedReport>;
}

/**
 * The canvases a game draws to, by the renderer that draws them: Pixi's,
 * which draws the engine's draw list; Bevy's, which needs the build with its
 * renderer; or both, the same size in device pixels, to compare.
 */
export type GameSurfaces =
  | { mode: "pixi"; pixi: OffscreenCanvas }
  | { mode: "bevy"; bevy: OffscreenCanvas }
  | { mode: "compare"; pixi: OffscreenCanvas; bevy: OffscreenCanvas };

class WorkerInputBridge {
  private readonly reader: SharedCanvasInputReader;
  private paused = false;

  constructor(
    config: SharedCanvasInputConfig,
    private readonly app: BevyApp,
    private readonly onResize: (size: CanvasSize) => void,
  ) {
    this.reader = new SharedCanvasInputReader(config);
  }

  drain() {
    this.reader.drain((event) => {
      switch (event.type) {
        case SharedCanvasEventType.Keyboard:
          if (event.action === SharedCanvasEventAction.Down) {
            this.app.handle_key_down(event.key, event.repeat);
            return;
          }

          this.app.handle_key_up(event.key, event.repeat);
          return;
        case SharedCanvasEventType.Pointer:
          if (event.pointerKind === SharedCanvasPointerKind.Touch) {
            switch (event.action) {
              case SharedCanvasEventAction.Move:
                this.app.handle_touch_move(event.pointerId, event.x, event.y);
                return;
              case SharedCanvasEventAction.Down:
                this.app.handle_touch_start(event.pointerId, event.x, event.y);
                return;
              case SharedCanvasEventAction.Up:
                this.app.handle_touch_end(event.pointerId, event.x, event.y);
                return;
              case SharedCanvasEventAction.Leave:
                this.app.handle_touch_cancel(event.pointerId, event.x, event.y);
                return;
              default:
                return;
            }
          }

          switch (event.action) {
            case SharedCanvasEventAction.Move:
              this.app.handle_mouse_move(event.x, event.y);
              return;
            case SharedCanvasEventAction.Down:
              this.app.handle_mouse_move(event.x, event.y);
              this.app.handle_mouse_down({ button: event.button });
              return;
            case SharedCanvasEventAction.Up:
              this.app.handle_mouse_move(event.x, event.y);
              this.app.handle_mouse_up({ button: event.button });
              return;
            case SharedCanvasEventAction.Leave:
              this.app.handle_mouse_leave();
              return;
            default:
              return;
          }
        case SharedCanvasEventType.Wheel:
          this.app.handle_mouse_wheel(
            event.deltaX,
            event.deltaY,
            event.deltaMode !== SharedCanvasWheelDeltaMode.Pixel,
          );
          return;
        case SharedCanvasEventType.FocusChange:
          if (event.action === SharedCanvasEventAction.Blur) {
            this.app.handle_canvas_blur();
          }
          return;
        case SharedCanvasEventType.Resize:
          {
            const size = {
              width: event.width,
              height: event.height,
              scaleFactor: event.scaleFactor,
            };
            this.app.resize(size);
            this.onResize(size);
          }
          return;
        case SharedCanvasEventType.Visibility:
          this.paused = event.action === SharedCanvasEventAction.Hidden;
          return;
        default:
          return;
      }
    });
  }

  shouldUpdate() {
    return !this.paused;
  }
}

/**
 * Score one hypothetical engagement, or a column of them.
 *
 * A top-level export rather than a method on the game, because the calculator
 * asks about an engagement no board holds: it needs no canvas, no replay and no
 * match, and it answers while a game is paused or before one exists. The
 * numbers are AWVM's, reached through the same reducer a real order goes
 * through.
 */
export const forecastBattle = async (
  request: BattleRequestWire,
): Promise<BattleForecastResponse> => {
  return (await engine()).glue.battle_forecast(request);
};

/** The name, game and players of a move planner file. */
export const readMovePlanner = async (data: Uint8Array): Promise<MovePlannerSummary> => {
  return (await engine()).glue.move_planner_players(data);
};

/**
 * Everything the calculator's pickers may offer, read off the ruleset.
 *
 * Fetched once and held by the caller. Units, terrain and commanders come from
 * the same tables that resolve a shot, so a picker cannot offer a unit the
 * rules lack or disagree with them about what it costs.
 */
export const loadBattleCatalog = async (): Promise<BattleCatalog> => {
  return (await engine()).glue.battle_catalog();
};

/**
 * Every brush the editor can load, with the tile each one draws.
 *
 * A top-level export for the same reason the battle catalog is one: the
 * palette is a fact about the game and not about a board, so it answers before
 * a map is open. The buildings and the units come in the colors of the army
 * that is named, because that is what the picker has to show.
 */
export const loadEditorPalette = async (factionCode: string | null): Promise<EditorPalette> => {
  return (await engine()).glue.editorPalette(factionCode);
};

/**
 * Loads the engine build that draws with `build`'s renderer. The page asks
 * before anything else, so the calculator's and the editor's helpers load
 * the same build as the board.
 */
export const selectBuild = async (build: EngineBuild): Promise<void> => {
  await selectEngineBuild(build);
};

export const createGame = async (
  surfaces: GameSurfaces,
  display: CanvasDisplay,
  assetPaths: ReadonlyMap<TextureKey, string>,
  inputConfig: SharedCanvasInputConfig,
  onEvents: (news: BoardNews) => void,
) => {
  // The engine needs absolute URLs. Vite gives the assets root-relative paths,
  // so resolving them against this module uses only its origin.
  const assetConfig = resolveGameAssets(assetPaths, import.meta.url);
  // Pixi decodes the sheets and makes its renderer while the engine loads.
  let sheets: ReturnType<typeof loadSheets> | undefined;
  // `compared` keeps the drawing buffer, since comparing reads the canvas
  // after the frame that drew it.
  const pixiBackend = (canvas: OffscreenCanvas, compared: boolean) =>
    settleSheets((sheets ??= loadSheets(assetConfig.staticAssetUrls))).then((settled) =>
      PixiBackend.create({
        canvas,
        width: display.width,
        height: display.height,
        sheets: settled,
        preserveDrawingBuffer: compared,
      }),
    );
  const comparing = surfaces.mode === "compare";
  const [{ build, glue, memory }, pixi, parity] = await Promise.all([
    engine(),
    surfaces.mode === "bevy" ? undefined : pixiBackend(surfaces.pixi, comparing),
    // Only a game that compares loads the comparisons.
    comparing ? import("./render/parity/control.ts") : undefined,
  ]);
  let drawn = surfaces;
  if (surfaces.mode !== "pixi" && build !== "bevy") {
    // The page asked for Bevy, but this build has no Bevy renderer: Pixi
    // draws on the canvas it was given, or alone when comparing.
    console.warn(`Bevy cannot draw with the ${build} build: Pixi draws instead`);
    drawn = { mode: "pixi", pixi: surfaces.mode === "compare" ? surfaces.pixi : surfaces.bevy };
  }
  const backend =
    drawn.mode === "bevy" ? undefined : (pixi ?? (await pixiBackend(drawn.pixi, false)));
  if (backend) assertNodeLayout(glue.drawNodeLayout());

  // With both renderers drawing, their frames can be compared, while the
  // page shows the board: from its first view until it is put away.
  const comparison =
    drawn.mode === "compare" && parity
      ? parity.compareFrames(parity.canvasParitySource(drawn.bevy, drawn.pixi))
      : undefined;
  const events = new EventPost(onEvents);
  /**
   * Ask the engine for the board the page numbered `generation`, newer than
   * any asked for before (the page's mailbox sends them in order). Once it
   * is taken the page is told, in order with the events, and the comparison
   * is hidden as the board on screen is put away: a match sent again to
   * keep its view stays on the page as it reloads.
   */
  // The one check the page relies on that a board is asked for in the order
  // numbered: the runner numbers and sends them in order, so a board out of
  // it is refused here, to its request, and never reaches the engine (which
  // drops one too, for a host of its own, in `request_board`).
  const ask = (generation: number, load: () => void, keepView = false) => {
    if (!events.isNewest(generation)) {
      throw new Error(`Board ${generation} was asked for after a newer one`);
    }
    load();
    events.asked(generation);
    if (!keepView) comparison?.hide();
  };
  let panic: string | undefined;
  const app: BevyApp = new glue.BevyApp(
    drawn.mode === "pixi" ? null : drawn.bevy,
    display,
    assetConfig,
    { drawList: backend !== undefined },
    (event) => {
      if (event.type === "BoardView") comparison?.show();
      events.post(event);
    },
    (message) => {
      panic = message;
    },
  );
  const inputBridge = new WorkerInputBridge(inputConfig, app, ({ width, height }) =>
    backend?.resize(width, height),
  );

  const onCrash = (error: unknown) => {
    loop.stop();
    console.error("The game engine crashed:", error);
    const { message, stack } = describeThrown(error);
    onEvents({ crashed: { message: panic ?? message, stack } });
  };
  const loop = new FrameLoop({
    engine: app,
    memory,
    input: inputBridge,
    presenter: backend,
    onCrash,
  });
  // The engine loads assets in tasks of its own, which no call of ours runs:
  // a trap in one reaches only the worker.
  const onUncaught = (error: unknown) => {
    if (error instanceof WebAssembly.RuntimeError) onCrash(error);
  };
  globalThis.addEventListener("error", (event) => {
    // The page would hear of it a second time, in Firefox before `crashed`.
    if (event.error instanceof WebAssembly.RuntimeError) event.preventDefault();
    onUncaught(event.error);
  });
  globalThis.addEventListener("unhandledrejection", (event: PromiseRejectionEvent) =>
    onUncaught(event.reason),
  );
  const debug = proxy<DebugTools>({
    stepFrames: async (count, { frameTime } = {}) => loop.stepFrames(count, frameTime),
    resume: async () => loop.resume(),
    timings: async () => loop.timings.summary(),
    liveFeed: async () => app.live_feed_report(),
  });
  const parityControl = comparison?.attach(loop) ?? null;
  loop.start();

  const commands = boardCommands(app, loop, events);
  return proxy<GameInstance>({
    ...commands,
    newReplay: async (bytes: Uint8Array, generation: number) => {
      ask(generation, () => app.new_replay(bytes, generation));
    },
    loadMovePlanner: async (data: Uint8Array, setup: MovePlannerSetup, generation: number) => {
      ask(generation, () => app.load_move_planner(data, setup, generation));
    },
    loadMapPreview: async (mapId: number, generation: number) => {
      ask(generation, () => app.preview_map(mapId, generation));
    },
    leaveMatchBoard: async (generation: number) => {
      ask(generation, () => app.leave_match_board(generation));
      // Settled as the next update takes it, as a board's command is.
      await loop.nextFrame();
      await events.heard();
    },
    loadMatchMap: async (
      map: AwbrnMapDocument,
      players: MatchPlayers,
      isUnseen: boolean,
      generation: number,
    ) => {
      ask(generation, () => app.load_match_map(map, players, isUnseen, generation));
    },
    loadLiveMatch: async (
      map: AwbrnMapDocument,
      players: MatchPlayers,
      observation: unknown,
      matchId: string,
      index: number,
      keepView: boolean,
      generation: number,
    ) => {
      ask(
        generation,
        () => app.load_live_match(map, players, observation, matchId, index, keepView, generation),
        keepView,
      );
    },
    loadLesson: async (lesson: Lesson, generation: number) => {
      ask(generation, () => app.load_lesson(lesson, generation));
    },
    returnLesson: async (position: number, generation: number) => {
      ask(generation, () => app.return_lesson(position, generation), true);
    },
    applyLiveTransition: async (matchId: string, index: number, transition: ObservedTransition) => {
      app.apply_live_transition(matchId, index, transition);
    },
    reviewShow: async (
      ticket: number,
      transition: unknown,
      at: { x: number; y: number } | null,
    ) => {
      app.review_show(ticket, transition, at?.x, at?.y);
    },
    reviewLand: async (ticket: number, transition: unknown) => {
      app.review_land(ticket, transition);
    },
    setReducedMotion: async (reduced: boolean) => {
      app.set_reduced_motion(reduced);
    },
    setStillBoard: async (still: boolean) => {
      app.set_still_board(still);
      backend?.setStill(still);
    },
    setCoarsePointer: async (coarse: boolean) => {
      app.set_coarse_pointer(coarse);
    },
    setBoardCover: async (bottom: number) => {
      app.set_board_cover(bottom);
    },
    openEditor: async (map: AwbrnMapDocument, generation: number) => {
      ask(generation, () => app.open_editor(map, generation));
    },
    openBlankEditor: async (width: number, height: number, generation: number) => {
      ask(generation, () => app.open_blank_editor(width, height, generation));
    },
    readEditorDocument: async (name: string, author: string, ticket: number) =>
      app.editor_document(name, author, ticket) as AwbrnMapDocument,
    debug: async () => debug,
    parity: async () => parityControl,
  });
};
