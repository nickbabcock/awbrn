import { describe, expect, it } from "vitest";
import { describeParity, parseComparePreset } from "./presets.ts";

describe("compare presets", () => {
  it("reads a stored preset, or falls back to side by side", () => {
    expect(parseComparePreset("wipe")).toBe("wipe");
    expect(parseComparePreset("heatmap")).toBe("heatmap");
    expect(parseComparePreset("overlay")).toBe("side");
    expect(parseComparePreset(null)).toBe("side");
  });

  it("describes the last comparison and the count", () => {
    expect(describeParity(null, null)).toBe("No frame compared yet");
    const latest = {
      frame: 12,
      width: 4,
      height: 4,
      tolerance: 2,
      differing: 3,
      maxDelta: 9,
      meanDelta: 0.1,
      bounds: null,
      elapsed: 1,
    };
    expect(describeParity(latest, null)).toBe("Frame 12: 3 px over ±2, max Δ 9");
    expect(describeParity(latest, { checked: 5, over: 2, maxDelta: 9, worst: null })).toBe(
      "Frame 12: 3 px over ±2, max Δ 9 · 2 of 5 frames over",
    );
  });
});
