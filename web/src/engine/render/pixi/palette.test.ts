import { describe, expect, it } from "vitest";
import { ColorPalette } from "./palette.ts";

describe("ColorPalette", () => {
  it("keeps one texture per 8-bit sRGB color, cut from the middle of its block", () => {
    const palette = new ColorPalette(2, 2);
    const ink = palette.get(0.05, 0.06, 0.08)!;
    expect(palette.get(0.05, 0.06, 0.08)).toBe(ink);
    // Within half a step of 255 is the same texel.
    expect(palette.get(0.0501, 0.06, 0.08)).toBe(ink);
    const red = palette.get(1, 0, 0)!;
    expect(red).not.toBe(ink);
    expect(red.source).toBe(ink.source);
    expect(ink.frame).toMatchObject({ x: 1, y: 1, width: 1, height: 1 });
    expect(red.frame).toMatchObject({ x: 4, y: 1, width: 1, height: 1 });

    const texels = palette.source.resource as Uint8Array;
    const at = (x: number, y: number) =>
      Array.from(texels.subarray((y * 6 + x) * 4, (y * 6 + x) * 4 + 4));
    // The whole 3×3 block holds the color, opaque.
    for (const [x, y] of [
      [0, 0],
      [1, 1],
      [2, 2],
    ])
      expect(at(x, y)).toEqual([13, 15, 20, 255]);
    expect(at(3, 0)).toEqual([255, 0, 0, 255]);
    expect(palette.source.format).toBe("rgba8unorm-srgb");
    expect(palette.source.scaleMode).toBe("nearest");
  });

  it("uploads new colors once, and has none to give once full", () => {
    const palette = new ColorPalette(1, 2);
    let updates = 0;
    palette.source.on("update", () => updates++);
    palette.get(0, 0, 0);
    palette.get(1, 1, 1);
    palette.flush();
    palette.flush();
    expect(updates).toBe(1);
    expect(palette.get(0.5, 0.5, 0.5)).toBeUndefined();
    expect(palette.get(0, 0, 0)).toBeDefined();
    expect(palette.size).toBe(2);
  });
});
