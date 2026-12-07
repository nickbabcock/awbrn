import { describe, expect, it } from "vitest";
import { fadedSides, fadeLooks } from "./board_fades.ts";

describe("the board's edge fades", () => {
  const map = { width: 30, height: 20 };

  it("fades every side with more map past it", () => {
    expect(fadedSides({ x: 5, y: 5, width: 10, height: 8 }, map)).toEqual({
      left: true,
      right: true,
      top: true,
      bottom: true,
    });
  });

  it("drops the fade on a side the view has come to the map's edge on", () => {
    // The whole map's width in view, its last row reached.
    expect(fadedSides({ x: 0, y: 12, width: 30, height: 8 }, map)).toEqual({
      left: false,
      right: false,
      top: true,
      bottom: false,
    });
  });

  it("counts half a tile or less past a side as the edge, and more as more map", () => {
    expect(fadedSides({ x: 0.25, y: 0, width: 10, height: 8 }, map).left).toBe(false);
    expect(fadedSides({ x: 0.5, y: 0, width: 10, height: 8 }, map).left).toBe(false);
    expect(fadedSides({ x: 0.59, y: 0, width: 10, height: 8 }, map).left).toBe(true);
    expect(fadedSides({ x: 19.75, y: 0, width: 10, height: 8 }, map).right).toBe(false);
  });

  it("fades no side of a map shown whole with its frame's room around it", () => {
    // 2.4 logical pixels of room at 2x, a 32-pixel tile, on every side.
    const room = 2.4 / 32;
    expect(
      fadedSides({ x: -room, y: -1 - room, width: 30 + 2 * room, height: 21 + 2 * room }, map),
    ).toEqual({ left: false, right: false, top: false, bottom: false });
  });

  it("fades the top over the overhang row above the first tile row, and not past it", () => {
    expect(fadedSides({ x: 0, y: 0, width: 10, height: 8 }, map).top).toBe(true);
    expect(fadedSides({ x: 0, y: -0.6, width: 10, height: 8 }, map).top).toBe(false);
    // The slack edge: the overhang row all in view.
    expect(fadedSides({ x: 0, y: -1, width: 10, height: 8 }, map).top).toBe(false);
  });

  it("holds a side steady through a settle, and drops only the one that changed", () => {
    const all = { left: true, right: true, top: true, bottom: false };
    expect(fadeLooks(all, all, true)).toEqual({
      left: "shown",
      right: "shown",
      top: "shown",
      bottom: "hidden",
    });
    // The view came to the left edge in the settle: that side alone goes.
    expect(fadeLooks({ ...all, left: false }, all, true)).toEqual({
      left: "gone",
      right: "shown",
      top: "shown",
      bottom: "hidden",
    });
    expect(fadeLooks({ ...all, bottom: true }, all, true).bottom).toBe("gone");
    // Out of the settle, each side shows its state.
    expect(fadeLooks({ ...all, left: false }, all, false).left).toBe("hidden");
    expect(fadeLooks({ ...all, bottom: true }, null, false).bottom).toBe("shown");
  });
});
