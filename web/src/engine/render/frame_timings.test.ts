import { describe, expect, it } from "vitest";
import { FrameTimings } from "./frame_timings.ts";

describe("FrameTimings", () => {
  it("summarizes the frames in its window", () => {
    const timings = new FrameTimings(4);
    // Five frames 16 ms apart: the first falls out of the window.
    [9, 1, 2, 3, 4].forEach((update, i) => timings.record(i * 16, update, update * 2));
    const summary = timings.summary();
    expect(summary.frames).toBe(4);
    expect(summary.update).toEqual({ mean: 2.5, p50: 3, p95: 4, max: 4 });
    expect(summary.present.max).toBe(8);
    expect(summary.interval).toEqual({ mean: 16, p50: 16, p95: 16, max: 16 });
  });

  it("does not count a pause as a frame interval", () => {
    const timings = new FrameTimings();
    timings.record(0, 1, 1);
    timings.record(16, 1, 1);
    timings.record(5000, 1, 1);
    expect(timings.summary().interval.max).toBe(16);
  });

  it("is empty before a frame and after clearing", () => {
    const timings = new FrameTimings();
    expect(timings.summary().update.mean).toBe(0);
    timings.record(0, 3, 3);
    timings.clear();
    expect(timings.summary()).toMatchObject({ frames: 0, update: { max: 0 } });
  });
});
