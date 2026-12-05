import { describe, expect, it } from "vitest";
import {
  ParitySchedule,
  countReport,
  emptyParityStats,
  parityReport,
  withoutImages,
} from "./schedule.ts";

describe("ParitySchedule", () => {
  it("compares only when asked, with no interval", () => {
    const schedule = new ParitySchedule();
    expect(schedule.due(1, true, false)).toBe(false);
    expect(schedule.due(2, false, true)).toBe(true);
  });

  it("compares at most every interval frames, once the draw list changed", () => {
    const schedule = new ParitySchedule();
    schedule.interval = 3;
    const compared: number[] = [];
    const changes = [true, false, false, false, false, true, false, false, false, false];
    changes.forEach((changed, i) => {
      const frame = i + 1;
      if (schedule.due(frame, changed, false)) {
        schedule.begin(frame);
        schedule.end();
        compared.push(frame);
      }
    });
    // Frame 1 is the first; 2 to 5 change nothing; 6 changes, and 7 to 10
    // follow it without another change.
    expect(compared).toEqual([1, 6]);
  });

  it("remembers a change made between due frames", () => {
    const schedule = new ParitySchedule();
    schedule.interval = 4;
    expect(schedule.due(1, true, false)).toBe(true);
    schedule.begin(1);
    schedule.end();
    expect(schedule.due(2, true, false)).toBe(false);
    expect(schedule.due(3, false, false)).toBe(false);
    expect(schedule.due(4, false, false)).toBe(false);
    expect(schedule.due(5, false, false)).toBe(true);
  });

  it("holds unasked comparisons while one is being made, but not asked ones", () => {
    const schedule = new ParitySchedule();
    schedule.interval = 1;
    schedule.begin(1);
    expect(schedule.due(2, true, false)).toBe(false);
    expect(schedule.due(2, true, true)).toBe(true);
    schedule.end();
    expect(schedule.due(3, false, false)).toBe(true);
  });

  it("refuses an interval that is not a whole number of frames", () => {
    const schedule = new ParitySchedule();
    expect(() => (schedule.interval = -1)).toThrow(RangeError);
    expect(() => (schedule.interval = 1.5)).toThrow(RangeError);
  });
});

describe("parity reports", () => {
  const diff = {
    differing: 3,
    maxDelta: 40,
    meanDelta: 0.5,
    bounds: { x: 1, y: 2, width: 3, height: 1 },
  };

  it("shapes a diff into a report that owns its bounds", () => {
    const report = parityReport(7, 10, 8, 2, diff, 4.5);
    expect(report).toEqual({ frame: 7, width: 10, height: 8, tolerance: 2, elapsed: 4.5, ...diff });
    expect(report.bounds).not.toBe(diff.bounds);
  });

  it("drops images", () => {
    const image = {} as ImageBitmap;
    const report = {
      ...parityReport(1, 1, 1, 2, diff, 0),
      heatmap: image,
      bevy: image,
      pixi: image,
    };
    const bare = withoutImages(report);
    expect(bare).not.toHaveProperty("heatmap");
    expect(bare).not.toHaveProperty("bevy");
    expect(bare).not.toHaveProperty("pixi");
    expect(bare.differing).toBe(3);
  });

  it("counts frames over the tolerance and keeps the worst", () => {
    const clean = parityReport(1, 1, 1, 2, { ...diff, differing: 0, maxDelta: 2, bounds: null }, 0);
    const bad = parityReport(2, 1, 1, 2, diff, 0);
    const worse = parityReport(3, 1, 1, 2, { ...diff, differing: 9, maxDelta: 12 }, 0);
    let stats = emptyParityStats();
    for (const report of [clean, bad, worse, bad]) stats = countReport(stats, report);
    expect(stats).toEqual({
      checked: 4,
      skipped: 0,
      over: 3,
      maxDelta: 40,
      worst: { frame: 3, differing: 9, maxDelta: 12 },
    });
  });
});
