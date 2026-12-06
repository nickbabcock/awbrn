import { describe, expect, it, vi } from "vitest";
import type { BevyApp, GameEvent } from "#/wasm/awbrn_wasm.js";
import { boardCommands, type BoardCommands } from "./board_commands.ts";
import { EventPost } from "./event_post.ts";
import { FrameLoop } from "./render/frame_loop.ts";

const view = { type: "BoardView" } as GameEvent;

/**
 * The board's commands over an engine that says its view each update, a
 * frame loop drawn by hand, and a page that runs what it is sent when told.
 */
function board() {
  const acks: (() => void)[] = [];
  const events = new EventPost(() => new Promise<void>((resolve) => acks.push(resolve)));
  const frames: (() => void)[] = [];
  const update = vi.fn(() => events.post(view));
  const app = new Proxy({} as Record<string, unknown>, {
    get: (target, name: string) => (target[name] ??= vi.fn(() => false)),
  });
  const loop = new FrameLoop({
    engine: {
      update,
      drain_draw_list: vi.fn(),
      set_frame_time: vi.fn(),
    } as never,
    memory: {} as never,
    input: { drain: () => {}, shouldUpdate: () => true },
    requestFrame: (callback) => frames.push(callback),
  });
  loop.start();
  const commands = boardCommands(app as unknown as BevyApp, loop, events);
  const drawFrame = () => frames.shift()!();
  const ack = () => {
    for (const resolve of acks.splice(0)) resolve();
  };
  return { ack, app, commands, drawFrame, update };
}

async function isSettled(promise: Promise<unknown>): Promise<boolean> {
  let settled = false;
  void promise.then(() => (settled = true));
  for (let i = 0; i < 5; i++) await Promise.resolve();
  return settled;
}

type Call<K extends keyof BoardCommands> = [K, Parameters<BoardCommands[K]>];

describe("the board's commands", () => {
  it.each<Call<keyof BoardCommands>>([
    ["plannerOrder", [{} as never]],
    ["plannerSetPreviewedPlayer", [1]],
    ["plannerUndo", []],
    ["plannerRedo", []],
    ["plannerReset", []],
    ["plannerSetHp", [1, 5]],
    ["plannerDeleteUnit", [1]],
    ["plannerSetAfterStrikes", [true]],
    ["plannerSetLuck", ["low"]],
    ["setReplayViewpoint", [1, false]],
    ["setPlayerDisplayFaction", [1, 2]],
    ["replayStep", [1]],
    ["replayStepTurn", [1]],
    ["replaySeek", [3]],
    ["replayJump", [3]],
    ["replaySeekEnd", []],
    ["replaySetPlaying", [true]],
    ["replaySetSpeed", [4]],
    ["zoomStep", [1]],
    ["fitBoard", []],
    ["restoreView", []],
    ["openView", [2]],
    ["centerOn", [{ x: 1, y: 2 }, false]],
    ["editorCommand", [{} as never]],
  ])("settle %s once a frame has taken it and the page has heard it", async (name, args) => {
    const { ack, commands, drawFrame } = board();
    const settled = (commands[name] as (...args: unknown[]) => Promise<unknown>)(...args);
    expect(await isSettled(settled)).toBe(false);
    drawFrame();
    expect(await isSettled(settled)).toBe(false);
    ack();
    expect(await isSettled(settled)).toBe(true);
  });

  it.each<Call<keyof BoardCommands>>([
    ["chooseUnitAction", [0]],
    ["highlightUnitAction", [0]],
    ["rejectPendingCommand", []],
    ["enterBoardReview", []],
    ["exitBoardReview", []],
    ["dismissUnitAction", ["back"]],
  ])(
    "settle %s after the frame it draws at once, once the page has heard it",
    async (name, args) => {
      const { ack, commands } = board();
      const settled = (commands[name] as (...args: unknown[]) => Promise<unknown>)(...args);
      expect(await isSettled(settled)).toBe(false);
      ack();
      expect(await isSettled(settled)).toBe(true);
    },
  );

  it("puts a match's board away once the page has heard what its last frame said", async () => {
    // The last frame's view is on its way to the page on the events' port,
    // and the reply to this call on another: the page drops what the board
    // says until the call settles, so it settles after the page has heard it.
    const { ack, app, commands, drawFrame } = board();
    drawFrame();
    const left = commands.leaveMatchBoard();
    expect(app.leave_match_board).toHaveBeenCalledOnce();
    expect(await isSettled(left)).toBe(false);
    ack();
    expect(await isSettled(left)).toBe(true);
  });

  it("says a dismissal closed the orders", async () => {
    const { ack, commands } = board();
    const closed = commands.dismissUnitAction("back");
    ack();
    await expect(closed).resolves.toBe(false);
  });

  it("shows a jump still waiting for its frame before a step goes from where it landed", async () => {
    const { ack, app, commands, update } = board();
    const jump = commands.replayJump(7);
    void commands.replayStep(1);
    const order = (mock: unknown) => (mock as ReturnType<typeof vi.fn>).mock.invocationCallOrder;
    expect(order(app.replay_jump)[0]).toBeLessThan(order(update)[0]!);
    expect(order(update)[0]).toBeLessThan(order(app.replay_step)[0]!);
    ack();
    expect(await isSettled(jump)).toBe(true);
  });

  it("keeps a dismissal waiting a frame while the orders stay open", async () => {
    const { ack, app, commands, drawFrame } = board();
    (app.unit_actions_open as ReturnType<typeof vi.fn>).mockReturnValue(true);
    const kept = commands.dismissUnitAction("pressOutside");
    ack();
    expect(await isSettled(kept)).toBe(false);
    drawFrame();
    ack();
    await expect(kept).resolves.toBe(true);
  });
});
