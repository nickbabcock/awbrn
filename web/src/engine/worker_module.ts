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
  GameEvent,
  MovePlannerSetup,
  MovePlannerSummary,
  TextureKey,
} from "#/wasm/awbrn_wasm.js";
import type { ObservedTransition } from "#/wasm/awbrn_server.js";
import type { PlayerCommand } from "#/matches/match_protocol.ts";
import { resolveGameAssets } from "./resolve_game_assets";
import { proxy, transfer } from "comlink";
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
import { ParityMonitor, canvasParitySource } from "./render/parity/capture.ts";
import type { ParityCaptureOptions } from "./render/parity/capture.ts";
import type { ParityReport, ParityStats } from "./render/parity/schedule.ts";
import { PixiBackend } from "./render/pixi/backend.ts";
import { loadSheets, settleSheets } from "./render/pixi/sheet_loader.ts";

/** Where each luck roll of a planner attack lands in its range. */
export type PlannerLuck = "low" | "average" | "high";

export interface LiveMatchPlayer {
  playerId: number;
  factionId: number;
}

/** A point on the board canvas, in CSS pixels from its top-left corner. */
export interface CanvasPoint {
  x: number;
  y: number;
}

/** A tile on the map grid, from the top-left tile. */
export interface BoardTile {
  x: number;
  y: number;
}

export interface GameInstance {
  newReplay: (source: File | FileSystemFileHandle | Uint8Array) => Promise<void>;
  loadMovePlanner: (data: Uint8Array, setup: MovePlannerSetup) => Promise<void>;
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
  loadMapPreview: (mapId: number) => Promise<void>;
  leaveMatchBoard: () => Promise<void>;
  loadMatchMap: (
    map: AwbrnMapDocument,
    players: LiveMatchPlayer[],
    isUnseen: boolean,
  ) => Promise<void>;
  loadLiveMatch: (
    map: AwbrnMapDocument,
    players: LiveMatchPlayer[],
    observation: unknown,
    keepView: boolean,
  ) => Promise<void>;
  applyLiveTransition: (transition: ObservedTransition) => Promise<void>;
  setPlayerDisplayFaction: (playerId: number, factionId: number | null) => Promise<void>;
  chooseUnitAction: (index: number) => Promise<void>;
  /**
   * Let go of the orders. Settles true when the engine kept them, having
   * said nothing of them in the frames that took the dismissal: the page may
   * show again orders it put away at once.
   */
  dismissUnitAction: (how: Dismissal) => Promise<boolean>;
  highlightUnitAction: (index: number | null) => Promise<void>;
  rejectPendingCommand: () => Promise<void>;
  enterBoardReview: () => Promise<void>;
  exitBoardReview: () => Promise<void>;
  applyReviewState: (transition: unknown) => Promise<void>;
  replayStep: (delta: number) => Promise<void>;
  replayStepTurn: (delta: number) => Promise<void>;
  replaySeek: (index: number) => Promise<void>;
  replayJump: (index: number) => Promise<void>;
  replaySeekEnd: () => Promise<void>;
  replaySetPlaying: (playing: boolean) => Promise<void>;
  replaySetSpeed: (multiple: number) => Promise<void>;
  zoomStep: (steps: number, anchor?: CanvasPoint) => Promise<void>;
  fitBoard: () => Promise<void>;
  restoreView: () => Promise<void>;
  openView: (scale: number) => Promise<void>;
  centerOn: (tile: BoardTile, ease: boolean) => Promise<void>;
  setReducedMotion: (reduced: boolean) => Promise<void>;
  setCoarsePointer: (coarse: boolean) => Promise<void>;
  setBoardCover: (bottom: number) => Promise<void>;
  openEditor: (map: AwbrnMapDocument) => Promise<void>;
  openBlankEditor: (width: number, height: number) => Promise<void>;
  editorCommand: (command: EditorCommand) => Promise<void>;
  readEditorDocument: (name: string, author: string) => Promise<AwbrnMapDocument>;
  /**
   * Stops the engine advancing on its own, or lets it again; `stepFrame`
   * advances it one frame and shows it. For looking at a frame closely.
   */
  setFramesPaused: (paused: boolean) => Promise<void>;
  stepFrame: () => Promise<void>;
  /** Advances the clock by `seconds` each frame, or by the real clock for null. */
  setFrameTime: (seconds: number | null) => Promise<void>;
  /**
   * Pauses, fixes the frame time (a 60th of a second unless given), and draws
   * `count` frames, one per animation frame, each moving the clock on by it.
   * Any other frame drawn while paused, such as a jump's, moves it on by the
   * same, until `resumeFrames`. With `capture`, and both renderers drawing,
   * each frame is compared and its report returned.
   */
  stepFrames: (count: number, options?: StepFramesOptions) => Promise<ParityReport[]>;
  /** Runs again, on the real clock, after `stepFrames`. */
  resumeFrames: () => Promise<void>;
  /** How long recent frames took to update and to draw. */
  frameTimings: () => Promise<FrameTimingSummary>;
  /**
   * Comparing Bevy's frames with Pixi's, when both draw: the last comparison
   * and the count so far. Null when only one renderer draws.
   */
  parity: () => Promise<ParityStatus | null>;
  /**
   * Compares the next frame drawn. A paused game draws one that does not
   * move the clock, unless `drawWhenPaused` is false: then the comparison
   * waits for the next frame stepped.
   */
  captureParity: (
    options?: ParityCaptureOptions,
    drawWhenPaused?: boolean,
  ) => Promise<ParityReport>;
  /**
   * Compares a frame unasked at most every `frames` frames, once the draw
   * list has changed; 0 stops it. `tolerance` sets the channel difference a
   * pixel may have and still match.
   */
  setParityInterval: (frames: number, tolerance?: number) => Promise<void>;
  resetParityStats: () => Promise<void>;
}

export interface StepFramesOptions {
  /** Seconds each frame advances the clock by; a 60th by default. */
  frameTime?: number;
  /** Compares each frame, keeping the images these options ask for. */
  capture?: ParityCaptureOptions | boolean;
}

/** The images a report holds, to send rather than copy. */
function reportImages({ heatmap, bevy, pixi }: ParityReport): ImageBitmap[] {
  return [heatmap, bevy, pixi].filter((image) => image !== undefined);
}

export interface ParityStatus {
  latest: ParityReport | null;
  stats: ParityStats;
  interval: number;
  tolerance: number;
}

/**
 * The bytes of an archive, whichever way it arrived.
 *
 * A file the reader picked and a file the page fetched are the same archive to
 * the engine, so the difference is settled here rather than in a second entry
 * point beside the first.
 */
async function replayBytes(source: File | FileSystemFileHandle | Uint8Array): Promise<Uint8Array> {
  if (source instanceof Uint8Array) {
    return source;
  }
  const file = source instanceof FileSystemFileHandle ? await source.getFile() : source;
  return new Uint8Array(await file.arrayBuffer());
}

/**
 * The canvases a game draws to: Bevy's, which needs the build with its
 * renderer, and Pixi's, which draws the engine's draw list. Each is the same
 * size in device pixels.
 */
export interface GameSurfaces {
  bevy?: OffscreenCanvas;
  pixi?: OffscreenCanvas;
}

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
            this.app.handle_key_down_code(event.keyCode, event.repeat);
            return;
          }

          this.app.handle_key_up_code(event.keyCode, event.repeat);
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
 * A match's map as a smallmap, as a PNG, with each seat's holdings in the
 * army it sat in: `armies` gives each seat's army, as an AWBW faction id, in
 * seat order. A top-level export: the picture needs the match, not a board.
 *
 * The engine draws the pixels and the browser encodes them, so the engine
 * carries no image encoder.
 */
export const drawSeatedSmallMap = async (
  map: AwbrnMapDocument,
  armies: Uint8Array,
): Promise<Blob> => {
  const pixels = (await engine()).glue.seated_small_map(map, armies);
  try {
    const { width, height } = pixels;
    const canvas = new OffscreenCanvas(width, height);
    const context = canvas.getContext("2d");
    if (!context) throw new Error("No 2D canvas to draw the minimap on.");
    context.putImageData(
      new ImageData(new Uint8ClampedArray(pixels.takeRgba()), width, height),
      0,
      0,
    );
    return await canvas.convertToBlob({ type: "image/png" });
  } finally {
    pixels.free();
  }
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

/**
 * With both renderers drawing, a comparison at most every this many frames,
 * and only after the draw list changed.
 */
const PARITY_INTERVAL = 30;

export const createGame = async (
  surfaces: GameSurfaces,
  display: CanvasDisplay,
  assetPaths: ReadonlyMap<TextureKey, string>,
  inputConfig: SharedCanvasInputConfig,
  onEvents: (events: GameEvent[]) => void,
) => {
  // The engine needs absolute URLs. Vite gives the assets root-relative paths,
  // so resolving them against this module uses only its origin.
  const assetConfig = resolveGameAssets(assetPaths, import.meta.url);
  if (!surfaces.bevy && !surfaces.pixi) {
    throw new Error("A game needs a canvas to draw to");
  }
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
  const [{ build, glue, memory }, pixi] = await Promise.all([
    engine(),
    surfaces.pixi && pixiBackend(surfaces.pixi, surfaces.bevy !== undefined),
  ]);
  let backend = pixi;
  if (surfaces.bevy && build !== "bevy") {
    // The page asked for Bevy, but this build has no Bevy renderer: Pixi
    // draws on the canvas it was given, or alone when comparing.
    console.warn(`Bevy cannot draw with the ${build} build: Pixi draws instead`);
    backend ??= await pixiBackend(surfaces.bevy, false);
    surfaces = { pixi: surfaces.pixi ?? surfaces.bevy };
  }
  const drawList = backend !== undefined;
  if (drawList) assertNodeLayout(glue.drawNodeLayout());

  // With both renderers drawing, their frames can be compared, while the
  // page shows the board: from its first view until it is put away.
  const monitor =
    surfaces.bevy && surfaces.pixi
      ? new ParityMonitor(canvasParitySource(surfaces.bevy, surfaces.pixi))
      : undefined;
  /**
   * A board is put away, or another starts loading: the page hides it. Called
   * once the engine has taken the board asked for: one it refuses leaves the
   * last board where it was, shown.
   */
  const boardHidden = () => monitor?.hide();

  // One update reports its position, roster and day separately. Sent as one
  // message, the page redraws once for them rather than once for each, which
  // is what keeps it free to read a drag while the board follows it.
  //
  // The view alone goes at once, as the engine settles it, rather than after
  // the frame is drawn. The page and the worker still present on frames of
  // their own, so what the page sets beside the board (a menu on its tile,
  // the frame round the map) may land a frame after the canvas either way.
  let pending: GameEvent[] | null = null;
  // What the engine last said of the orders: how many times it has, and
  // whether they were open.
  let ordersSaid = 0;
  let isOrdersOpen = false;
  const app: BevyApp = new glue.BevyApp(
    surfaces.bevy ?? null,
    display,
    assetConfig,
    { drawList },
    (event) => {
      if (event.type === "UnitActionsChanged") {
        ordersSaid++;
        isOrdersOpen = event.destination !== undefined;
      }
      if (event.type === "BoardView") {
        monitor?.show();
        onEvents([event]);
        return;
      }
      if (pending === null) {
        pending = [];
        queueMicrotask(() => {
          const events = pending!;
          pending = null;
          onEvents(events);
        });
      }
      pending.push(event);
    },
  );
  const inputBridge = new WorkerInputBridge(inputConfig, app, ({ width, height }) =>
    backend?.resize(width, height),
  );

  const loop = new FrameLoop({
    engine: app,
    memory,
    input: inputBridge,
    presenter: backend && { backend, render: (now) => backend.render(now) },
  });
  // Calls answered by the next frame the engine draws, once it has shown them.
  // A jump still waiting for its frame was asked for before the move asked
  // for now, so it is shown first and the move goes from where it landed.
  const showWaitingJumps = () => loop.flushAwaiting();

  if (monitor) {
    monitor.schedule.interval = PARITY_INTERVAL;
    loop.onFrame((frame, { changed }) => monitor.onFrame(frame, changed));
  }
  const requireMonitor = () => {
    if (!monitor) throw new Error("Comparing frames needs both renderers: ?renderer=compare");
    return monitor;
  };
  loop.start();

  return proxy<GameInstance>({
    newReplay: async (source: File | FileSystemFileHandle | Uint8Array) => {
      const bytes = await replayBytes(source);
      app.new_replay(bytes);
      boardHidden();
    },
    loadMovePlanner: async (data: Uint8Array, setup: MovePlannerSetup) => {
      app.load_move_planner(data, setup);
      boardHidden();
    },
    plannerOrder: async (command: PlayerCommand) => {
      app.planner_order(command);
    },
    plannerSetPreviewedPlayer: async (playerId: number | null) => {
      app.planner_set_previewed_player(playerId ?? undefined);
    },
    plannerUndo: async () => {
      app.planner_undo();
    },
    plannerRedo: async () => {
      app.planner_redo();
    },
    plannerReset: async () => {
      app.planner_reset();
    },
    plannerSetHp: async (unitId: number, hp: number) => {
      app.planner_set_hp(unitId, hp);
    },
    plannerDeleteUnit: async (unitId: number) => {
      app.planner_delete_unit(unitId);
    },
    plannerSetAfterStrikes: async (on: boolean) => {
      app.planner_set_after_strikes(on);
    },
    plannerSetLuck: async (luck: PlannerLuck) => {
      app.planner_set_luck(luck);
    },
    setReplayViewpoint: async (playerId: number | null, followsActivePlayer: boolean) => {
      app.set_replay_viewpoint(playerId ?? undefined, followsActivePlayer);
    },
    loadMapPreview: async (mapId: number) => {
      app.preview_map(mapId);
      boardHidden();
    },
    leaveMatchBoard: async () => {
      boardHidden();
      app.leave_match_board();
    },
    loadMatchMap: async (map: AwbrnMapDocument, players: LiveMatchPlayer[], isUnseen: boolean) => {
      app.load_match_map(map, players, isUnseen);
      boardHidden();
    },
    loadLiveMatch: async (
      map: AwbrnMapDocument,
      players: LiveMatchPlayer[],
      observation: unknown,
      keepView: boolean,
    ) => {
      // The board sent again for the same match stays on the page as it
      // reloads, at the view it had.
      app.load_live_match(map, players, observation, keepView);
      if (!keepView) boardHidden();
    },
    applyLiveTransition: async (transition: ObservedTransition) => {
      app.apply_live_transition(transition);
    },
    setPlayerDisplayFaction: async (playerId: number, factionId: number | null) => {
      app.set_player_display_faction(playerId, factionId);
    },
    chooseUnitAction: async (index: number) => {
      app.choose_unit_action(index);
      loop.drawFrame();
    },
    dismissUnitAction: async (how: Dismissal) => {
      const said = ordersSaid;
      app.dismiss_unit_action(how);
      loop.drawFrame();
      // Orders that close may say so a frame on; open orders the engine says
      // nothing of over two frames are kept.
      if (isOrdersOpen && ordersSaid === said) await loop.nextFrame();
      return isOrdersOpen && ordersSaid === said;
    },
    highlightUnitAction: async (index: number | null) => {
      app.highlight_unit_action(index ?? undefined);
      loop.drawFrame();
    },
    rejectPendingCommand: async () => {
      app.reject_pending_command();
      loop.drawFrame();
    },
    enterBoardReview: async () => {
      app.enter_board_review();
      loop.drawFrame();
    },
    exitBoardReview: async () => {
      app.exit_board_review();
      loop.drawFrame();
    },
    applyReviewState: async (transition: unknown) => {
      app.apply_review_state(transition);
    },
    replayStep: async (delta: number) => {
      showWaitingJumps();
      app.replay_step(delta);
    },
    replayStepTurn: async (delta: number) => {
      showWaitingJumps();
      app.replay_step_turn(delta);
    },
    replaySeek: async (index: number) => {
      showWaitingJumps();
      app.replay_seek(index);
    },
    replayJump: (index: number) => {
      app.replay_jump(index);
      return loop.nextFrame();
    },
    replaySeekEnd: async () => {
      showWaitingJumps();
      app.replay_seek_end();
    },
    replaySetPlaying: async (playing: boolean) => {
      app.replay_set_playing(playing);
    },
    replaySetSpeed: async (multiple: number) => {
      app.replay_set_speed(multiple);
    },
    zoomStep: async (steps: number, anchor?: CanvasPoint) => {
      app.zoom_step(steps, anchor?.x, anchor?.y);
    },
    fitBoard: async () => {
      app.fit_board();
    },
    restoreView: async () => {
      app.restore_view();
    },
    openView: async (scale: number) => {
      app.open_view(scale);
    },
    centerOn: async (tile: BoardTile, ease: boolean) => {
      app.center_on(tile.x, tile.y, ease);
    },
    setReducedMotion: async (reduced: boolean) => {
      app.set_reduced_motion(reduced);
    },
    setCoarsePointer: async (coarse: boolean) => {
      app.set_coarse_pointer(coarse);
    },
    setBoardCover: async (bottom: number) => {
      app.set_board_cover(bottom);
    },
    openEditor: async (map: AwbrnMapDocument) => {
      app.open_editor(map);
      boardHidden();
    },
    openBlankEditor: async (width: number, height: number) => {
      app.open_blank_editor(width, height);
      boardHidden();
    },
    editorCommand: async (command: EditorCommand) => {
      app.editor_command(command);
    },
    readEditorDocument: async (name: string, author: string) =>
      app.editor_document(name, author) as AwbrnMapDocument,
    setFramesPaused: async (paused: boolean) => {
      loop.setPaused(paused);
    },
    stepFrame: async () => {
      loop.step();
    },
    setFrameTime: async (seconds: number | null) => {
      loop.setFrameTime(seconds);
    },
    stepFrames: async (count: number, options: StepFramesOptions = {}) => {
      if (!Number.isInteger(count) || count < 0) {
        throw new RangeError(`Cannot step ${count} frames`);
      }
      const capture = options.capture === true ? {} : options.capture || undefined;
      if (capture) requireMonitor();
      const frameTime = options.frameTime ?? 1 / 60;
      // Each step carries its frame time too, so another call setting the
      // loop's meanwhile does not change this one's steps.
      loop.pauseAt(frameTime);
      const reports: ParityReport[] = [];
      try {
        for (let i = 0; i < count; i++) {
          // Asked for as the step draws, so the report is of this step's frame
          // whatever else draws one meanwhile.
          let report: Promise<ParityReport> | undefined;
          await loop.stepOnNextFrame({
            frameTime,
            before: capture && (() => (report = monitor!.capture(capture))),
          });
          if (report) reports.push(await report);
        }
      } catch (error) {
        // The images of the steps compared so far go nowhere: closed here.
        for (const image of reports.flatMap(reportImages)) image.close();
        throw error;
      }
      return transfer(reports, reports.flatMap(reportImages));
    },
    resumeFrames: async () => {
      loop.setFrameTime(null);
      loop.setPaused(false);
    },
    frameTimings: async () => loop.timings.summary(),
    parity: async () =>
      monitor
        ? {
            latest: monitor.latest,
            stats: monitor.stats,
            interval: monitor.schedule.interval,
            tolerance: monitor.tolerance,
          }
        : null,
    captureParity: async (options: ParityCaptureOptions = {}, drawWhenPaused = true) => {
      const parity = requireMonitor();
      let report!: Promise<ParityReport>;
      if (loop.paused && drawWhenPaused) {
        // A frame of its own for the comparison, which does not move a
        // paused game on.
        await loop.stepOnNextFrame({
          frameTime: 0,
          before: () => (report = parity.capture(options)),
        });
      } else {
        report = parity.capture(options);
      }
      const done = await report;
      return transfer(done, reportImages(done));
    },
    setParityInterval: async (frames: number, tolerance?: number) => {
      const parity = requireMonitor();
      parity.schedule.interval = frames;
      if (tolerance !== undefined) parity.tolerance = tolerance;
    },
    resetParityStats: async () => {
      requireMonitor().resetStats();
    },
  });
};
