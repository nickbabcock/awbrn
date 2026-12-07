import { describe, expect, it, vi } from "vitest";
import {
  NOT_DRAWN_FRAMES,
  NOT_DRAWN_MS,
  ParityMonitor,
  ParityNotDrawn,
  ParityNotShown,
  canvasParitySource,
  isBlank,
} from "./capture.ts";
import type { ParitySource } from "./capture.ts";

/** A 2×1 frame: one pixel the same in both, one apart by `delta` in red. */
function frames(delta: number) {
  return {
    bevy: new Uint8ClampedArray([10, 20, 30, 255, 100, 0, 0, 255]),
    pixi: new Uint8ClampedArray([10, 20, 30, 255, 100 + delta, 0, 0, 255]),
  };
}

function bitmap(pixels: Uint8ClampedArray, width = 2, height = 1) {
  return { width, height, close: vi.fn(), pixels } as unknown as ImageBitmap & {
    close: ReturnType<typeof vi.fn>;
    pixels: Uint8ClampedArray;
  };
}

function harness(delta = 0, now?: () => number) {
  const made: ImageBitmap[] = [];
  let next = frames(delta);
  const source: ParitySource = {
    snapshot: vi.fn(async () => ({ bevy: bitmap(next.bevy), pixi: bitmap(next.pixi) })),
    pixels: (image) => (image as ReturnType<typeof bitmap>).pixels,
    image: vi.fn(async (rgba: Uint8ClampedArray, width: number, height: number) => {
      const image = bitmap(rgba, width, height);
      made.push(image);
      return image;
    }),
  };
  let clock = 0;
  const monitor = new ParityMonitor(source, now ?? (() => (clock += 5)));
  // A board shown, as the engine reports one.
  monitor.show();
  return {
    monitor,
    source,
    made,
    setDelta: (d: number) => (next = frames(d)),
  };
}

/** Lets the comparison started by a frame finish. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("ParityMonitor", () => {
  it("compares the next frame drawn for a call, and keeps it as the latest", async () => {
    const { monitor, source } = harness(9);
    const report = monitor.capture();
    expect(source.snapshot).not.toHaveBeenCalled();
    monitor.onFrame(4, false);
    expect(source.snapshot).toHaveBeenCalledOnce();
    await expect(report).resolves.toEqual({
      report: {
        frame: 4,
        width: 2,
        height: 1,
        tolerance: 2,
        differing: 1,
        maxDelta: 9,
        meanDelta: expect.any(Number),
        bounds: { x: 1, y: 0, width: 1, height: 1 },
        elapsed: 5,
      },
    });
    expect(monitor.latest).toMatchObject({ frame: 4, differing: 1 });
    expect(monitor.stats).toMatchObject({ checked: 1, over: 1, maxDelta: 9 });
  });

  it("compares unasked only the frames its schedule says are due", async () => {
    // When a frame is due is the schedule's to say: see schedule.test.ts.
    const { monitor, source } = harness();
    monitor.schedule.interval = 2;
    monitor.onFrame(2, true);
    await settle();
    monitor.onFrame(3, true);
    await settle();
    expect(source.snapshot).toHaveBeenCalledOnce();
    expect(monitor.latest?.frame).toBe(2);
    expect(monitor.stats).toMatchObject({ checked: 1, over: 0 });
  });

  it("skips and counts the frames due unasked while the board is hidden", async () => {
    const { monitor, source } = harness();
    monitor.schedule.interval = 2;
    // A board put away: what is drawn until the next is shown is not seen.
    monitor.hide();
    for (let frame = 1; frame <= 6; frame++) monitor.onFrame(frame, true);
    await settle();
    expect(source.snapshot).not.toHaveBeenCalled();
    expect(monitor.stats).toMatchObject({ checked: 0, skipped: 3 });

    // From its first view the board is compared again, moving or not.
    monitor.show();
    monitor.onFrame(8, false);
    await settle();
    expect(source.snapshot).toHaveBeenCalledOnce();
    expect(monitor.stats).toMatchObject({ checked: 1, skipped: 3 });
    monitor.resetStats();
    expect(monitor.stats).toMatchObject({ checked: 0, skipped: 0 });
  });

  it("has a call made while the board is hidden wait for it to be shown", async () => {
    const { monitor, source } = harness(9);
    monitor.hide();
    const report = monitor.capture();
    monitor.onFrame(1, true);
    monitor.onFrame(2, true);
    await settle();
    expect(source.snapshot).not.toHaveBeenCalled();
    monitor.show();
    monitor.onFrame(3, false);
    await expect(report).resolves.toMatchObject({ report: { frame: 3, differing: 1 } });
    // A call waiting is not counted skipped: it is answered, later.
    expect(monitor.stats).toMatchObject({ checked: 1, skipped: 0 });
  });

  it("refuses a call whose board is not shown in time", async () => {
    vi.useFakeTimers();
    try {
      const { monitor } = harness(0, () => Date.now());
      monitor.hide();
      const report = monitor.capture();
      const refused = expect(report).rejects.toBeInstanceOf(ParityNotShown);
      monitor.onFrame(1, true);
      await vi.advanceTimersByTimeAsync(NOT_DRAWN_MS);
      await refused;

      // Shown before its time, a call is answered and not refused after.
      const shown = monitor.capture();
      await vi.advanceTimersByTimeAsync(NOT_DRAWN_MS / 2);
      monitor.show();
      monitor.onFrame(2, false);
      await vi.advanceTimersByTimeAsync(NOT_DRAWN_MS);
      await expect(shown).resolves.toMatchObject({ report: { frame: 2 } });
    } finally {
      vi.useRealTimers();
    }
  });

  it("refuses a call made while hidden when the board is shown but no frame comes", async () => {
    vi.useFakeTimers();
    try {
      const { monitor } = harness(0, () => Date.now());
      monitor.hide();
      const report = monitor.capture();
      const refused = expect(report).rejects.toBeInstanceOf(ParityNotShown);
      await vi.advanceTimersByTimeAsync(NOT_DRAWN_MS / 2);
      // Shown by a view the engine reports while its loop draws nothing.
      monitor.show();
      await vi.advanceTimersByTimeAsync(NOT_DRAWN_MS / 2);
      await refused;

      // A call made while shown waits for the next frame however long.
      const shown = monitor.capture();
      await vi.advanceTimersByTimeAsync(NOT_DRAWN_MS * 2);
      monitor.onFrame(1, false);
      await expect(shown).resolves.toMatchObject({ report: { frame: 1 } });
    } finally {
      vi.useRealTimers();
    }
  });

  it("says a call waiting on a hidden board was not shown, after a renderer had not drawn", async () => {
    vi.useFakeTimers();
    try {
      const { monitor, source } = harness(0, () => Date.now());
      vi.mocked(source.snapshot).mockRejectedValueOnce(new ParityNotDrawn());
      const report = monitor.capture();
      const refused = expect(report).rejects.toBeInstanceOf(ParityNotShown);
      monitor.onFrame(1, true);
      await vi.advanceTimersByTimeAsync(0);
      monitor.hide();
      await vi.advanceTimersByTimeAsync(NOT_DRAWN_MS);
      await refused;
    } finally {
      vi.useRealTimers();
    }
  });

  it("answers each call at its own tolerance, counting at the monitor's", async () => {
    const { monitor } = harness(3);
    const strict = monitor.capture();
    const loose = monitor.capture({ tolerance: 4 });
    monitor.onFrame(1, true);
    expect((await strict).report.differing).toBe(1);
    expect((await loose).report.differing).toBe(0);
    expect(monitor.stats.over).toBe(1);
  });

  it("gives images only when asked, or only over the tolerance, and closes the rest", async () => {
    const { monitor, source, setDelta } = harness(0);
    const always = monitor.capture({ heatmap: true, frames: true });
    const over = monitor.capture({ heatmap: "over", frames: "over" });
    monitor.onFrame(1, true);
    const first = await always;
    expect(first.images?.heatmap).toBeDefined();
    expect(first.images?.bevy).toBeDefined();
    expect(first.images?.pixi).toBeDefined();
    const second = await over;
    expect(second.images).toBeUndefined();
    expect((first.images!.bevy as ReturnType<typeof bitmap>).close).not.toHaveBeenCalled();

    setDelta(50);
    const overNow = monitor.capture({ heatmap: "over", frames: "over" });
    monitor.onFrame(2, true);
    const third = await overNow;
    expect(third.images?.heatmap).toBeDefined();
    expect(third.images?.bevy).toBeDefined();
    // The heatmap marks the differing pixel only.
    expect(Array.from((third.images!.heatmap as ReturnType<typeof bitmap>).pixels)).toEqual([
      0, 0, 0, 0, 255, 205, 0, 255,
    ]);

    const bare = monitor.capture();
    monitor.onFrame(3, true);
    await bare;
    const snapshot = await (source.snapshot as ReturnType<typeof vi.fn>).mock.results[2].value;
    expect(snapshot.bevy.close).toHaveBeenCalledOnce();
    expect(snapshot.pixi.close).toHaveBeenCalledOnce();
  });

  it("gives every call asking for the frames its own", async () => {
    const { monitor, source, made } = harness(3);
    const first = monitor.capture({ frames: true });
    const second = monitor.capture({ frames: true });
    monitor.onFrame(1, true);
    const [a, b] = await Promise.all([first, second]);
    expect(a.images?.bevy).toBeDefined();
    expect(b.images?.bevy).toBeDefined();
    expect(b.images?.bevy).not.toBe(a.images?.bevy);
    expect(b.images?.pixi).not.toBe(a.images?.pixi);
    // The copies are made from the same pixels, and nothing given is closed.
    expect(made).toEqual([b.images?.bevy, b.images?.pixi]);
    expect(source.image).toHaveBeenCalledTimes(2);
    for (const image of [a.images?.bevy, a.images?.pixi, b.images?.bevy, b.images?.pixi]) {
      expect(
        (image as unknown as { close: ReturnType<typeof vi.fn> }).close,
      ).not.toHaveBeenCalled();
    }
  });

  it("rejects the calls waiting on a comparison that failed", async () => {
    const { monitor, source } = harness();
    vi.mocked(source.snapshot).mockImplementationOnce(() => {
      throw new Error("no bitmap");
    });
    const report = monitor.capture();
    monitor.onFrame(1, true);
    await expect(report).rejects.toThrow("no bitmap");
    // The schedule is free again.
    monitor.schedule.interval = 1;
    monitor.onFrame(2, true);
    await settle();
    expect(monitor.latest?.frame).toBe(2);
  });

  it("waits quietly for a renderer that has not drawn its first frame", async () => {
    const { monitor, source } = harness();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.mocked(source.snapshot).mockRejectedValueOnce(new ParityNotDrawn());
    monitor.schedule.interval = 1;
    // Unasked: nothing is said.
    monitor.onFrame(1, true);
    await settle();
    // Asked: the call goes on to the next frame.
    vi.mocked(source.snapshot).mockRejectedValueOnce(new ParityNotDrawn());
    const report = monitor.capture();
    monitor.onFrame(2, true);
    await settle();
    monitor.onFrame(3, true);
    await expect(report).resolves.toMatchObject({ report: { frame: 3, differing: 0 } });
    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  it("waits for a renderer whose canvas is still blank, until both have drawn once", async () => {
    const { monitor, source } = harness();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const blank = () => new Uint8ClampedArray(8);
    const blankBevy = async () => ({
      bevy: bitmap(blank()),
      pixi: bitmap(frames(0).pixi),
    });
    vi.mocked(source.snapshot).mockImplementationOnce(blankBevy);
    const report = monitor.capture();
    monitor.onFrame(1, true);
    await settle();
    monitor.onFrame(2, true);
    await expect(report).resolves.toMatchObject({ report: { frame: 2, differing: 0 } });
    expect(monitor.stats).toMatchObject({ checked: 1, over: 0 });
    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();

    // Once both have drawn, a blank frame is compared like any other.
    vi.mocked(source.snapshot).mockImplementationOnce(blankBevy);
    const later = monitor.capture();
    monitor.onFrame(3, true);
    await expect(later).resolves.toMatchObject({ report: { frame: 3, differing: 2 } });
  });

  it("calls a frame blank only when no pixel has any color, whatever its alpha", () => {
    expect(isBlank(new Uint8ClampedArray([0, 0, 0, 255, 0, 0, 0, 0]))).toBe(true);
    expect(isBlank(new Uint8ClampedArray([0, 0, 0, 255, 0, 0, 1, 255]))).toBe(false);
  });

  it("gives up on a renderer that never draws", async () => {
    const { monitor, source } = harness();
    vi.mocked(source.snapshot).mockRejectedValue(new ParityNotDrawn());
    const report = monitor.capture();
    monitor.onFrame(1, true);
    await settle();
    monitor.onFrame(1 + NOT_DRAWN_FRAMES, true);
    await expect(report).rejects.toThrow("has not drawn");
  });

  it("gives each call waiting on a renderer that never draws its own time", async () => {
    vi.useFakeTimers();
    try {
      const { monitor, source } = harness(0, () => Date.now());
      vi.mocked(source.snapshot).mockRejectedValue(new ParityNotDrawn());
      // A failure with no call waiting starts no clock.
      monitor.onFrame(1, false);
      await vi.advanceTimersByTimeAsync(NOT_DRAWN_MS - 100);
      const first = monitor.capture();
      let isFirstRefused = false;
      first.catch(() => (isFirstRefused = true));
      monitor.onFrame(2, true);
      await vi.advanceTimersByTimeAsync(NOT_DRAWN_MS / 2);
      const second = monitor.capture();
      let isSecondRefused = false;
      second.catch(() => (isSecondRefused = true));
      monitor.onFrame(3, true);
      // A paused loop draws nothing more.
      await vi.advanceTimersByTimeAsync(NOT_DRAWN_MS / 2 - 1);
      expect(isFirstRefused).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(isFirstRefused).toBe(true);
      await expect(first).rejects.toThrow("has not drawn");
      expect(isSecondRefused).toBe(false);
      await vi.advanceTimersByTimeAsync(NOT_DRAWN_MS / 2);
      await expect(second).rejects.toThrow("has not drawn");

      // A call made once all those are refused is timed again.
      const third = monitor.capture();
      monitor.onFrame(4, true);
      const refused = expect(third).rejects.toThrow("has not drawn");
      await vi.advanceTimersByTimeAsync(NOT_DRAWN_MS);
      await refused;
    } finally {
      vi.useRealTimers();
    }
  });

  it("calls a canvas that cannot be copied after a comparison a failure", async () => {
    const { monitor, source } = harness();
    monitor.onFrame(1, true);
    const first = monitor.capture();
    monitor.onFrame(2, true);
    await first;
    vi.mocked(source.snapshot).mockRejectedValueOnce(new ParityNotDrawn());
    const report = monitor.capture();
    monitor.onFrame(3, true);
    await expect(report).rejects.toThrow("could not be copied");
  });

  it("calls a canvas that cannot be copied not drawn", async () => {
    const drawn = new OffscreenCanvasStub(2, 1);
    const undrawn = new OffscreenCanvasStub(2, 1);
    vi.stubGlobal(
      "createImageBitmap",
      vi.fn(async (canvas: unknown) => {
        if (canvas === undrawn) {
          throw new DOMException("The ImageBitmap could not be allocated.", "InvalidStateError");
        }
        return bitmap(new Uint8ClampedArray(8));
      }),
    );
    try {
      const source = canvasParitySource(
        drawn as unknown as OffscreenCanvas,
        undrawn as unknown as OffscreenCanvas,
      );
      await expect(source.snapshot()).rejects.toBeInstanceOf(ParityNotDrawn);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("answers at the tolerance set when the frame was drawn, though it changes meanwhile", async () => {
    const { monitor, source } = harness(3);
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    const take = vi.mocked(source.snapshot).getMockImplementation()!;
    vi.mocked(source.snapshot).mockImplementationOnce(async () => {
      await held;
      return take();
    });
    const report = monitor.capture();
    monitor.onFrame(1, true);
    monitor.tolerance = 5;
    release();
    await expect(report).resolves.toMatchObject({ report: { tolerance: 2, differing: 1 } });
    expect(monitor.stats.over).toBe(1);
  });

  it("leaves the frames to the caller given them when a later answer fails", async () => {
    const { monitor, source } = harness(9);
    vi.mocked(source.image).mockRejectedValueOnce(new Error("no bitmap"));
    const first = monitor.capture({ frames: true });
    const second = monitor.capture({ heatmap: true });
    monitor.onFrame(1, true);
    const given = await first;
    await expect(second).rejects.toThrow("no bitmap");
    expect((given.images!.bevy as ReturnType<typeof bitmap>).close).not.toHaveBeenCalled();
    expect((given.images!.pixi as ReturnType<typeof bitmap>).close).not.toHaveBeenCalled();
  });

  it("refuses canvases of different sizes", async () => {
    const { monitor, source } = harness();
    vi.mocked(source.snapshot).mockResolvedValueOnce({
      bevy: bitmap(new Uint8ClampedArray(8)),
      pixi: bitmap(new Uint8ClampedArray(4), 1, 1),
    });
    const report = monitor.capture();
    monitor.onFrame(1, true);
    await expect(report).rejects.toThrow("Bevy's canvas is 2×1 and Pixi's 1×1");
  });

  it("refuses a tolerance out of range", () => {
    const { monitor } = harness();
    expect(() => (monitor.tolerance = -1)).toThrow(RangeError);
    monitor.tolerance = 4;
    expect(monitor.tolerance).toBe(4);
  });
});

describe("canvasParitySource", () => {
  it("closes the one copy made when the other fails", async () => {
    const made = bitmap(new Uint8ClampedArray(8));
    vi.stubGlobal(
      "createImageBitmap",
      vi.fn().mockResolvedValueOnce(made).mockRejectedValueOnce(new Error("lost")),
    );
    try {
      const source = canvasParitySource({} as OffscreenCanvas, {} as OffscreenCanvas);
      await expect(source.snapshot()).rejects.toThrow("lost");
      expect(made.close).toHaveBeenCalledOnce();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

class OffscreenCanvasStub {
  constructor(
    readonly width: number,
    readonly height: number,
  ) {}
}
