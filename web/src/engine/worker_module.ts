import init, {
  battle_catalog,
  battle_forecast,
  move_planner_players,
  editorPalette,
  type BattleCatalog,
  type BattleForecastResponse,
  type BattleRequestWire,
  type CanvasDisplay,
  type Dismissal,
  type EditorCommand,
  type EditorPalette,
  type GameEvent,
  type MovePlannerSetup,
  type MovePlannerSummary,
  type TextureKey,
  BevyApp,
} from "#/wasm/awbrn_wasm.js";
import type { ObservedTransition } from "#/wasm/awbrn_server.js";
import type { PlayerCommand } from "#/matches/match_protocol.ts";
import wasmPath from "#/wasm/awbrn_wasm_bg.wasm?url";
import { resolveGameAssets } from "./resolve_game_assets";
import { proxy } from "comlink";
import type { AwbrnMapDocument } from "#/maps/map_document.ts";
import {
  SharedCanvasEventAction,
  SharedCanvasEventType,
  SharedCanvasInputReader,
  SharedCanvasPointerKind,
  SharedCanvasWheelDeltaMode,
  type SharedCanvasInputConfig,
} from "#/canvas_courier/index.ts";

const initialized = init({ module_or_path: wasmPath });

export type GameDisplay = CanvasDisplay;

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

/** An sRGB color as CSS `rgba()` reads it: channels 0 to 255, alpha 0 to 1. */
export interface BoardColor {
  r: number;
  g: number;
  b: number;
  a: number;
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
  loadMatchMap: (map: AwbrnMapDocument) => Promise<void>;
  loadLiveMatch: (
    map: AwbrnMapDocument,
    players: LiveMatchPlayer[],
    observation: unknown,
  ) => Promise<void>;
  applyLiveTransition: (transition: ObservedTransition) => Promise<void>;
  setPlayerDisplayFaction: (playerId: number, factionId: number | null) => Promise<void>;
  chooseUnitAction: (index: number) => Promise<void>;
  dismissUnitAction: (how: Dismissal) => Promise<void>;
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
  zoomBy: (factor: number, anchor?: CanvasPoint) => Promise<void>;
  fitBoard: () => Promise<void>;
  zoomTo: (scale: number, tile?: BoardTile) => Promise<void>;
  restoreView: () => Promise<void>;
  openView: (scale: number) => Promise<void>;
  centerOn: (tile: BoardTile, ease: boolean) => Promise<void>;
  setReducedMotion: (reduced: boolean) => Promise<void>;
  setClearColor: (color: BoardColor) => Promise<void>;
  openEditor: (map: AwbrnMapDocument) => Promise<void>;
  openBlankEditor: (width: number, height: number) => Promise<void>;
  editorCommand: (command: EditorCommand) => Promise<void>;
  readEditorDocument: (name: string, author: string) => Promise<AwbrnMapDocument>;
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

class WorkerInputBridge {
  private readonly reader: SharedCanvasInputReader;
  private paused = false;

  constructor(
    config: SharedCanvasInputConfig,
    private readonly app: BevyApp,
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
          this.app.resize({
            width: event.width,
            height: event.height,
            scaleFactor: event.scaleFactor,
          });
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
  await initialized;
  return battle_forecast(request);
};

/**
 * Everything the calculator's pickers may offer, read off the ruleset.
 *
 * Fetched once and held by the caller. Units, terrain and commanders come from
 * the same tables that resolve a shot, so a picker cannot offer a unit the
 * rules lack or disagree with them about what it costs.
 */
/** The name, game and players of a move planner file. */
export const readMovePlanner = async (data: Uint8Array): Promise<MovePlannerSummary> => {
  await initialized;
  return move_planner_players(data);
};

export const loadBattleCatalog = async (): Promise<BattleCatalog> => {
  await initialized;
  return battle_catalog();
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
  await initialized;
  return editorPalette(factionCode);
};

export const createGame = async (
  canvas: OffscreenCanvas,
  display: CanvasDisplay,
  assetPaths: ReadonlyMap<TextureKey, string>,
  inputConfig: SharedCanvasInputConfig,
  onEvents: (events: GameEvent[]) => void,
) => {
  await initialized;
  // The engine needs absolute URLs. Vite gives the assets root-relative paths,
  // so resolving them against this module uses only its origin.
  const assetConfig = resolveGameAssets(assetPaths, import.meta.url);
  // One update reports its position, roster and day separately. Sent as one
  // message, the page redraws once for them rather than once for each, which
  // is what keeps it free to read a drag while the board follows it.
  let pending: GameEvent[] | null = null;
  const app = new BevyApp(canvas, display, assetConfig, (event) => {
    if (pending === null) {
      pending = [];
      queueMicrotask(() => {
        const events = pending!;
        pending = null;
        onEvents(events);
      });
    }
    pending.push(event);
  });
  const inputBridge = new WorkerInputBridge(inputConfig, app);

  // Calls answered by the next frame the engine draws, once it has shown them.
  let awaitingFrame: (() => void)[] = [];
  function drawFrame() {
    app.update();
    const shown = awaitingFrame;
    awaitingFrame = [];
    for (const resolve of shown) resolve();
  }
  function update() {
    inputBridge.drain();
    if (inputBridge.shouldUpdate()) drawFrame();
    requestAnimationFrame(update);
  }
  // A jump still waiting for its frame was asked for before the move asked
  // for now, so it is shown first and the move goes from where it landed.
  function showWaitingJumps() {
    if (awaitingFrame.length > 0) drawFrame();
  }
  requestAnimationFrame(update);

  return proxy<GameInstance>({
    newReplay: async (source: File | FileSystemFileHandle | Uint8Array) => {
      app.new_replay(await replayBytes(source));
    },
    loadMovePlanner: async (data: Uint8Array, setup: MovePlannerSetup) => {
      app.load_move_planner(data, setup);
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
    },
    loadMatchMap: async (map: AwbrnMapDocument) => {
      app.load_match_map(map);
    },
    loadLiveMatch: async (
      map: AwbrnMapDocument,
      players: LiveMatchPlayer[],
      observation: unknown,
    ) => {
      app.load_live_match(map, players, observation);
    },
    applyLiveTransition: async (transition: ObservedTransition) => {
      app.apply_live_transition(transition);
    },
    setPlayerDisplayFaction: async (playerId: number, factionId: number | null) => {
      app.set_player_display_faction(playerId, factionId);
    },
    chooseUnitAction: async (index: number) => {
      app.choose_unit_action(index);
      app.update();
    },
    dismissUnitAction: async (how: Dismissal) => {
      app.dismiss_unit_action(how);
      app.update();
    },
    highlightUnitAction: async (index: number | null) => {
      app.highlight_unit_action(index ?? undefined);
      app.update();
    },
    rejectPendingCommand: async () => {
      app.reject_pending_command();
      app.update();
    },
    enterBoardReview: async () => {
      app.enter_board_review();
      app.update();
    },
    exitBoardReview: async () => {
      app.exit_board_review();
      app.update();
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
      return new Promise<void>((resolve) => awaitingFrame.push(resolve));
    },
    replaySeekEnd: async () => {
      showWaitingJumps();
      app.replay_seek_end();
    },
    zoomBy: async (factor: number, anchor?: CanvasPoint) => {
      app.zoom_by(factor, anchor?.x, anchor?.y);
    },
    fitBoard: async () => {
      app.fit_board();
    },
    zoomTo: async (scale: number, tile?: BoardTile) => {
      app.zoom_to(scale, tile?.x, tile?.y);
    },
    restoreView: async () => {
      app.restore_view();
    },
    // Both commands land before the next frame, so the whole map never shows
    // on the way.
    openView: async (scale: number) => {
      app.fit_board();
      app.zoom_to(scale, undefined, undefined);
    },
    centerOn: async (tile: BoardTile, ease: boolean) => {
      app.center_on(tile.x, tile.y, ease);
    },
    setReducedMotion: async (reduced: boolean) => {
      app.set_reduced_motion(reduced);
    },
    setClearColor: async ({ r, g, b, a }: BoardColor) => {
      app.set_clear_color(r, g, b, a);
    },
    openEditor: async (map: AwbrnMapDocument) => {
      app.open_editor(map);
    },
    openBlankEditor: async (width: number, height: number) => {
      app.open_blank_editor(width, height);
    },
    editorCommand: async (command: EditorCommand) => {
      app.editor_command(command);
    },
    readEditorDocument: async (name: string, author: string) =>
      app.editor_document(name, author) as AwbrnMapDocument,
  });
};
