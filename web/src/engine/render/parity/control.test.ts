import { describe, expect, it, vi } from "vitest";
import { FrameLoop } from "../frame_loop.ts";
import type { ParitySource } from "./capture.ts";
import { compareFrames } from "./control.ts";

function bitmap() {
  return {
    width: 1,
    height: 1,
    close: vi.fn(),
    pixels: new Uint8ClampedArray([10, 20, 30, 255]),
  } as unknown as ImageBitmap & { close: ReturnType<typeof vi.fn>; pixels: Uint8ClampedArray };
}

/** A comparing game's frames: a loop with no renderer of its own, ticked by hand. */
function harness() {
  const frameTimes: (number | undefined)[] = [];
  const ticks: (() => void)[] = [];
  let failing = false;
  const loop = new FrameLoop({
    engine: {
      update: () => {
        if (failing) throw new Error("lost context");
      },
      drain_draw_list: () => {
        throw new Error("Bevy draws");
      },
      set_frame_time: (seconds?: number) => frameTimes.push(seconds),
    },
    memory: { buffer: new ArrayBuffer(0) },
    input: { drain: () => {}, shouldUpdate: () => true },
    requestFrame: (callback) => ticks.push(callback),
  });
  const snapshots: { bevy: ReturnType<typeof bitmap>; pixi: ReturnType<typeof bitmap> }[] = [];
  const source = {
    snapshot: vi.fn(async () => {
      const frame = { bevy: bitmap(), pixi: bitmap() };
      snapshots.push(frame);
      return frame;
    }),
    pixels: (image: ImageBitmap) => (image as ReturnType<typeof bitmap>).pixels,
    image: async () => bitmap(),
  } satisfies ParitySource;
  const comparison = compareFrames(source);
  comparison.show();
  const control = comparison.attach(loop);
  loop.start();
  return {
    loop,
    control,
    source,
    snapshots,
    frameTimes,
    tick: () => ticks.shift()!(),
    /** Has every frame fail to update, or update again. */
    fail: (fail: boolean) => (failing = fail),
  };
}

/** Lets the promises a frame settled run on. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("compareFrames", () => {
  it("has a paused game draw a frame of its own to compare, unless told to wait", async () => {
    const { loop, control, frameTimes, tick } = harness();
    loop.pauseAt(1 / 60);
    const drawn = control.capture();
    tick();
    await expect(drawn).resolves.toMatchObject({ report: { frame: 1 } });
    // Drawn without moving the game on.
    expect(frameTimes).toEqual([1 / 60, 0, 1 / 60]);

    let waited = false;
    const waiting = control.capture({ drawWhenPaused: false }).finally(() => (waited = true));
    tick();
    await settle();
    expect(waited).toBe(false);
    expect(loop.frames).toBe(1);
    void loop.stepOnNextFrame();
    tick();
    await expect(waiting).resolves.toMatchObject({ report: { frame: 2 } });
  });

  it("closes a paused capture's comparison when its frame fails, and lets one that fails go", async () => {
    const { loop, control, source, snapshots, tick, fail } = harness();
    loop.pauseAt(1 / 60);
    fail(true);
    const drawn = control.capture({ frames: true });
    tick();
    await expect(drawn).rejects.toThrow("lost context");
    // The comparison it asked for is of the next frame that draws.
    fail(false);
    void loop.stepOnNextFrame();
    tick();
    await settle();
    expect(snapshots).toHaveLength(1);
    expect(snapshots[0]!.bevy.close).toHaveBeenCalledOnce();
    expect(snapshots[0]!.pixi.close).toHaveBeenCalledOnce();

    // Failing too, the late comparison is no one's to report.
    fail(true);
    const failing = control.capture({ frames: true });
    tick();
    await expect(failing).rejects.toThrow("lost context");
    fail(false);
    vi.mocked(source.snapshot).mockRejectedValueOnce(new Error("no bitmap"));
    void loop.stepOnNextFrame();
    tick();
    await settle();
  });

  it("gives each step's frames, and closes those given when a later step fails", async () => {
    const { control, source, snapshots, tick } = harness();
    const stepping = control.stepAndCapture(2, { frames: true });
    tick();
    await settle();
    tick();
    const captures = await stepping;
    expect(captures.map(({ report }) => report.frame)).toEqual([1, 2]);
    expect(captures.map(({ images }) => images?.bevy)).toEqual(snapshots.map(({ bevy }) => bevy));
    expect(snapshots[0]!.bevy.close).not.toHaveBeenCalled();

    const take = vi.mocked(source.snapshot).getMockImplementation()!;
    vi.mocked(source.snapshot)
      .mockImplementationOnce(take)
      .mockRejectedValueOnce(new Error("no bitmap"));
    const failing = control.stepAndCapture(2, { frames: true });
    tick();
    await settle();
    tick();
    await expect(failing).rejects.toThrow("no bitmap");
    const given = snapshots[2]!;
    expect(given.bevy.close).toHaveBeenCalledOnce();
    expect(given.pixi.close).toHaveBeenCalledOnce();
  });

  it("closes a failed step's comparison when it arrives late, and lets one that fails go", async () => {
    const { loop, control, source, snapshots, tick, fail } = harness();
    fail(true);
    const stepping = control.stepAndCapture(1, { frames: true });
    tick();
    await expect(stepping).rejects.toThrow("lost context");
    // The comparison it asked for is of the next frame that draws.
    fail(false);
    void loop.stepOnNextFrame();
    tick();
    await settle();
    expect(snapshots).toHaveLength(1);
    expect(snapshots[0]!.bevy.close).toHaveBeenCalledOnce();
    expect(snapshots[0]!.pixi.close).toHaveBeenCalledOnce();

    // Failing too, the late comparison is no one's to report.
    fail(true);
    const failing = control.stepAndCapture(1, { frames: true });
    tick();
    await expect(failing).rejects.toThrow("lost context");
    fail(false);
    vi.mocked(source.snapshot).mockRejectedValueOnce(new Error("no bitmap"));
    void loop.stepOnNextFrame();
    tick();
    await settle();
  });
});
