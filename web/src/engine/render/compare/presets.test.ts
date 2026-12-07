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
    const stats = { checked: 5, skipped: 0, over: 2, maxDelta: 9, worst: null };
    expect(describeParity(latest, stats)).toBe(
      "Frame 12: 3 px over ±2, max Δ 9 · 2 of 5 frames over",
    );
    // Frames the page hid are said, not dropped.
    expect(describeParity(latest, { ...stats, skipped: 7 })).toBe(
      "Frame 12: 3 px over ±2, max Δ 9 · 2 of 5 frames over · 7 hidden frames skipped",
    );
    expect(describeParity(null, { ...stats, checked: 0, skipped: 3 })).toBe(
      "No frame compared yet · 3 hidden frames skipped",
    );
  });
});
