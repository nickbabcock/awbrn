import { describe, expect, it, vi } from "vitest";
import { ColorPalette } from "./palette.ts";

/** No color in use. */
const none = () => [];

describe("ColorPalette", () => {
  it("keeps one texture per 8-bit sRGB color, cut from the middle of its block", () => {
    const palette = new ColorPalette(2, 2);
    const ink = palette.get(0.05, 0.06, 0.08, none)!;
    expect(palette.get(0.05, 0.06, 0.08, none)).toBe(ink);
    // Within half a step of 255 is the same texel.
    expect(palette.get(0.0501, 0.06, 0.08, none)).toBe(ink);
    const red = palette.get(1, 0, 0, none)!;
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

  it("uploads new colors once", () => {
    const palette = new ColorPalette(1, 2);
    let updates = 0;
    palette.source.on("update", () => updates++);
    palette.get(0, 0, 0, none);
    palette.get(1, 1, 1, none);
    palette.flush();
    palette.flush();
    expect(updates).toBe(1);
  });

  it("lets go of the colors not drawn once full, and says once when all are", () => {
    const palette = new ColorPalette(1, 2);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const red = palette.get(1, 0, 0, none)!;
      const green = palette.get(0, 1, 0, none)!;
      // Full: green is no longer drawn, so blue takes its slot.
      const blue = palette.get(0, 0, 1, () => [red])!;
      expect(green.destroyed).toBe(true);
      expect(red.destroyed).toBe(false);
      expect(blue.frame).toEqual(green.frame);
      expect(Array.from((palette.source.resource as Uint8Array).subarray(52, 56))).toEqual([
        0, 0, 255, 255,
      ]);
      expect(palette.size).toBe(2);

      // Looked for once a frame: a color dropped after the look waits for the next.
      palette.flush();
      const inUse = vi.fn(() => [red, blue]);
      expect(palette.get(1, 1, 1, inUse)).toBeUndefined();
      expect(palette.get(0, 1, 1, inUse)).toBeUndefined();
      expect(inUse).toHaveBeenCalledOnce();
      expect(warn).toHaveBeenCalledOnce();
      expect(palette.get(1, 1, 0, () => [red])).toBeUndefined();
      palette.flush();
      expect(palette.get(1, 1, 0, () => [red])).toBeDefined();
      expect(blue.destroyed).toBe(true);
      expect(palette.get(1, 0, 0, none)).toBe(red);
    } finally {
      warn.mockRestore();
    }
  });
});
