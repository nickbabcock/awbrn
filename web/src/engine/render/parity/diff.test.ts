import { describe, expect, it } from "vitest";
import { diffFrames } from "./diff.ts";

function frame(width: number, height: number, rgba: number[]): Uint8ClampedArray {
  const pixels = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < pixels.length; i += 4) pixels.set(rgba, i);
  return pixels;
}

describe("diffFrames", () => {
  it("finds nothing between equal frames", () => {
    const a = frame(3, 2, [10, 20, 30, 255]);
    expect(diffFrames(a, a.slice(), 3, 2)).toEqual({
      differing: 0,
      maxDelta: 0,
      meanDelta: 0,
      bounds: null,
    });
  });

  it("counts pixels over the tolerance and bounds them", () => {
    const a = frame(4, 3, [100, 100, 100, 255]);
    const b = a.slice();
    // Within the tolerance, and alpha alone: neither counts.
    b[0] = 102;
    b[7] = 0;
    // (1, 1) and (2, 2) differ.
    b[(1 * 4 + 1) * 4 + 1] = 110;
    b[(2 * 4 + 2) * 4 + 2] = 40;
    const heatmap = new Uint8ClampedArray(a.length);
    const diff = diffFrames(a, b, 4, 3, { heatmap });
    expect(diff).toEqual({
      differing: 2,
      maxDelta: 60,
      meanDelta: (2 + 10 + 60) / 12,
      bounds: { x: 1, y: 1, width: 2, height: 2 },
    });
    expect([...heatmap.subarray(0, 4)]).toEqual([0, 0, 0, 0]);
    expect([...heatmap.subarray(20, 24)]).toEqual([255, 245, 0, 255]);
    expect([...heatmap.subarray(40, 44)]).toEqual([255, 195, 0, 255]);
    expect(diffFrames(a, b, 4, 3, { tolerance: 10 }).differing).toBe(1);
  });

  it("refuses frames of another size", () => {
    expect(() => diffFrames(frame(2, 2, [0, 0, 0, 0]), frame(2, 1, [0, 0, 0, 0]), 2, 2)).toThrow(
      /^Frames of/,
    );
  });

  it("refuses a heatmap of another size", () => {
    const same = frame(2, 2, [0, 0, 0, 0]);
    const heatmap = new Uint8ClampedArray(4);
    expect(() => diffFrames(same, same, 2, 2, { heatmap })).toThrow(/^A heatmap of 4 bytes/);
  });
});
