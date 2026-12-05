import { describe, expect, it } from "vitest";
import { placeBesideTile, type BoardTileBox } from "./tile_placement.ts";

const surface = { width: 800, height: 540 };
const card = { width: 248, height: 120 };
const INSET = 8;

/** The gap between the card and the tile, on the nearer axis; negative when they overlap. */
function clearance(tile: BoardTileBox, at: { left: number; top: number }) {
  const dx = Math.max(at.left - (tile.left + tile.size), tile.left - (at.left + card.width));
  const dy = Math.max(at.top - (tile.top + tile.size), tile.top - (at.top + card.height));
  return Math.max(dx, dy);
}

function onBoard(at: { left: number; top: number }) {
  return (
    at.left >= INSET &&
    at.top >= INSET &&
    at.left + card.width <= surface.width - INSET &&
    at.top + card.height <= surface.height - INSET
  );
}

describe("placeBesideTile", () => {
  const corners: Array<[string, BoardTileBox, "right" | "left"]> = [
    ["top left", { left: 64, top: 32, size: 32 }, "right"],
    ["top right", { left: 704, top: 32, size: 32 }, "left"],
    ["bottom left", { left: 64, top: 480, size: 32 }, "right"],
    ["bottom right", { left: 704, top: 480, size: 32 }, "left"],
  ];

  it.each(corners)("stands a tile clear of a target at the %s", (_, tile, side) => {
    const at = placeBesideTile(tile, surface, card, INSET);
    expect(clearance(tile, at)).toBeGreaterThanOrEqual(tile.size);
    expect(onBoard(at)).toBe(true);
    expect(side === "right" ? at.left > tile.left : at.left < tile.left).toBe(true);
  });

  it("opens down from a tile in the top half and up from one in the bottom half", () => {
    const high = { left: 64, top: 96, size: 32 };
    const low = { left: 64, top: 400, size: 32 };
    expect(placeBesideTile(high, surface, card, INSET).top).toBe(high.top);
    expect(placeBesideTile(low, surface, card, INSET).top).toBe(low.top + low.size - card.height);
  });

  it("goes above or below when neither side has room", () => {
    const narrow = { width: 300, height: 540 };
    const tile = { left: 134, top: 96, size: 32 };
    const at = placeBesideTile(tile, narrow, card, INSET);
    expect(at.top).toBe(tile.top + tile.size + tile.size);
  });

  it("goes above a tile in the bottom half when neither side has room", () => {
    const narrow = { width: 300, height: 540 };
    const tile = { left: 134, top: 400, size: 32 };
    const at = placeBesideTile(tile, narrow, card, INSET);
    expect(at.top + card.height).toBe(tile.top - tile.size);
  });

  it("takes the corner away from the tile when no side clears it", () => {
    const small = { width: 300, height: 200 };
    for (const [tile, corner] of [
      [
        { left: 100, top: 60, size: 32 },
        { left: 300 - 8 - card.width, top: 200 - 8 - card.height },
      ],
      [
        { left: 170, top: 110, size: 32 },
        { left: 8, top: 8 },
      ],
    ] as const) {
      const at = placeBesideTile(tile, small, card, INSET);
      expect({ left: at.left, top: at.top }).toEqual(corner);
    }
  });

  it("stays on the board for a target cut by the board's edge", () => {
    for (const tile of [
      { left: -16, top: -16, size: 32 },
      { left: 784, top: 524, size: 32 },
      { left: 400, top: -20, size: 32 },
    ]) {
      const at = placeBesideTile(tile, surface, card, INSET);
      expect(onBoard(at)).toBe(true);
      expect(clearance(tile, at)).toBeGreaterThanOrEqual(tile.size);
    }
  });

  it("keeps the inset beside a small tile cut by the near edge", () => {
    // Beside a tile cut at the left edge, and below one cut at the top of a
    // board too narrow for either side.
    const narrow = { width: 260, height: 540 };
    for (const [tile, board] of [
      [{ left: -3, top: 100, size: 5 }, surface],
      [{ left: 120, top: -3, size: 5 }, narrow],
    ] as const) {
      const at = placeBesideTile(tile, board, card, INSET);
      expect(at.left).toBeGreaterThanOrEqual(INSET);
      expect(at.top).toBeGreaterThanOrEqual(INSET);
      expect(clearance(tile, at)).toBeGreaterThanOrEqual(tile.size);
    }
  });
});
