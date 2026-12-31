import type { PlayerCommand } from "#/matches/match_protocol.ts";
import type { BevyApp, Dismissal, EditorCommand, ReplaySpeed, Tile } from "#/wasm/awbrn_wasm.js";
import type { EventPost } from "./event_post.ts";
import type { FrameLoop } from "./render/frame_loop.ts";
import type { CanvasPoint, GameInstance, PlannerLuck } from "./worker_module.ts";

/** The commands that act on the board in place, each settled as the engine takes it. */
export type BoardCommands = Pick<
  GameInstance,
  | "plannerOrder"
  | "plannerSetPreviewedPlayer"
  | "plannerUndo"
  | "plannerRedo"
  | "plannerReset"
  | "plannerSetHp"
  | "plannerDeleteUnit"
  | "plannerSetAfterStrikes"
  | "plannerSetLuck"
  | "lessonOrder"
  | "lessonPlay"
  | "lessonPlayCpu"
  | "setReplayViewpoint"
  | "setPlayerDisplayFaction"
  | "chooseUnitAction"
  | "nameTarget"
  | "dismissUnitAction"
  | "highlightUnitAction"
  | "rejectPendingCommand"
  | "reviewEnter"
  | "reviewExit"
  | "replayStep"
  | "replayStepTurn"
  | "replaySeek"
  | "replayJump"
  | "replaySeekEnd"
  | "replaySetPlaying"
  | "replaySetSpeed"
  | "zoomStep"
  | "fitBoard"
  | "restoreView"
  | "openView"
  | "centerOn"
  | "editorCommand"
>;

/**
 * The board's commands, given the engine, its frames and the page's events.
 *
 * A command the next update reads settles after it; one shown at once, after
 * its frame. Either way the page has heard what that frame said, so a caller
 * reads the page as the engine left it.
 */
export function boardCommands(
  app: BevyApp,
  loop: Pick<FrameLoop, "nextFrame" | "drawFrame" | "flushAwaiting">,
  events: Pick<EventPost, "heard">,
): BoardCommands {
  const taken = async () => {
    await loop.nextFrame();
    await events.heard();
  };
  const shown = () => {
    loop.drawFrame();
    return events.heard();
  };
  // Calls answered by the next frame the engine draws, once it has shown them.
  // A jump still waiting for its frame was asked for before the move asked
  // for now, so it is shown first and the move goes from where it landed.
  const showWaitingJumps = () => loop.flushAwaiting();

  return {
    plannerOrder: async (command: PlayerCommand) => {
      app.planner_order(command);
      await taken();
    },
    plannerSetPreviewedPlayer: async (playerId: number | null) => {
      app.planner_set_previewed_player(playerId ?? undefined);
      await taken();
    },
    plannerUndo: async () => {
      app.planner_undo();
      await taken();
    },
    plannerRedo: async () => {
      app.planner_redo();
      await taken();
    },
    plannerReset: async () => {
      app.planner_reset();
      await taken();
    },
    plannerSetHp: async (unitId: number, hp: number) => {
      app.planner_set_hp(unitId, hp);
      await taken();
    },
    plannerDeleteUnit: async (unitId: number) => {
      app.planner_delete_unit(unitId);
      await taken();
    },
    plannerSetAfterStrikes: async (on: boolean) => {
      app.planner_set_after_strikes(on);
      await taken();
    },
    plannerSetLuck: async (luck: PlannerLuck) => {
      app.planner_set_luck(luck);
      await taken();
    },
    lessonOrder: async (command: PlayerCommand) => {
      app.lesson_order(command);
      await taken();
    },
    lessonPlay: async (orders: PlayerCommand[]) => {
      app.lesson_play(orders);
      await taken();
    },
    lessonPlayCpu: async () => {
      app.lesson_play_cpu();
      await taken();
    },
    setReplayViewpoint: async (playerId: number | null, followsActivePlayer: boolean) => {
      app.set_replay_viewpoint(playerId ?? undefined, followsActivePlayer);
      await taken();
    },
    setPlayerDisplayFaction: async (playerId: number, factionId: number | null) => {
      app.set_player_display_faction(playerId, factionId);
      await taken();
    },
    chooseUnitAction: async (index: number) => {
      app.choose_unit_action(index);
      await shown();
    },
    nameTarget: async (target: Tile, fires: boolean) => {
      app.name_target(target.x, target.y, fires);
      await shown();
    },
    dismissUnitAction: async (how: Dismissal) => {
      app.dismiss_unit_action(how);
      await shown();
      // Orders that close may do so a frame on.
      if (app.unit_actions_open()) await taken();
      return app.unit_actions_open();
    },
    highlightUnitAction: async (index: number | null) => {
      app.highlight_unit_action(index ?? undefined);
      await shown();
    },
    rejectPendingCommand: async () => {
      app.reject_pending_command();
      await shown();
    },
    // A step of a reading, for the board the page numbered `ticket`: the
    // engine takes the steps in the order sent, on that board alone.
    reviewEnter: async (ticket: number) => {
      app.review_enter(ticket);
      await shown();
    },
    reviewExit: async (ticket: number) => {
      app.review_exit(ticket);
      await shown();
    },
    replayStep: async (delta: number) => {
      showWaitingJumps();
      app.replay_step(delta);
      await taken();
    },
    replayStepTurn: async (delta: number) => {
      showWaitingJumps();
      app.replay_step_turn(delta);
      await taken();
    },
    replaySeek: async (index: number) => {
      showWaitingJumps();
      app.replay_seek(index);
      await taken();
    },
    replayJump: async (index: number) => {
      app.replay_jump(index);
      await taken();
    },
    replaySeekEnd: async () => {
      showWaitingJumps();
      app.replay_seek_end();
      await taken();
    },
    replaySetPlaying: async (playing: boolean) => {
      app.replay_set_playing(playing);
      await taken();
    },
    replaySetSpeed: async (speed: ReplaySpeed) => {
      app.replay_set_speed(speed);
      await taken();
    },
    zoomStep: async (steps: number, anchor?: CanvasPoint) => {
      app.zoom_step(steps, anchor?.x, anchor?.y);
      await taken();
    },
    fitBoard: async () => {
      app.fit_board();
      await taken();
    },
    restoreView: async () => {
      app.restore_view();
      await taken();
    },
    openView: async (scale: number) => {
      app.open_view(scale);
      await taken();
    },
    centerOn: async (tile: Tile) => {
      app.center_on(tile.x, tile.y);
      await taken();
    },
    // Refused unless the board the page numbered `ticket` is the editor
    // asked for last.
    editorCommand: async (command: EditorCommand, ticket: number) => {
      app.editor_command(command, ticket);
      await taken();
    },
  };
}
