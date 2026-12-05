import { describe, expect, it } from "vitest";
import { tileCenterOnCanvas } from "./tile_anchor.ts";

describe("a tile's middle on the canvas", () => {
  it("follows the view as it pans and zooms", () => {
    const view = { x: 2, y: -1, width: 10, height: 8 };
    expect(tileCenterOnCanvas({ scale: 2, view }, { x: 4, y: 3 })).toEqual({ x: 80, y: 144 });
    expect(tileCenterOnCanvas({ scale: 2, view: { ...view, x: 3 } }, { x: 4, y: 3 })).toEqual({
      x: 48,
      y: 144,
    });
    expect(tileCenterOnCanvas({ scale: 1.5, view }, { x: 4, y: 3 })).toEqual({ x: 60, y: 108 });
  });

  it("puts a tile out of view outside the canvas", () => {
    const view = { x: 5, y: 5, width: 4, height: 4 };
    expect(tileCenterOnCanvas({ scale: 2, view }, { x: 0, y: 0 })).toEqual({ x: -144, y: -144 });
  });
});
