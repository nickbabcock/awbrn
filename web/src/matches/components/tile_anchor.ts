import type { BoardView } from "#/wasm/awbrn_wasm.js";

/** A tile is 16 map pixels; a board's scale says how many CSS pixels each. */
export const TILE_PX = 16;
/** The camera opens at 2x, so a tile is 32 CSS px. */
export const OPENING_SCALE = 2;

/**
 * The middle of a tile on the canvas, in CSS pixels from its top-left corner,
 * as the board's view places it: the sum the engine prints a menu's anchor
 * with, rounded to whole pixels as it rounds. A tile out of view lands outside
 * the canvas, where whatever is placed by it keeps to the board's edge.
 */
export function tileCenterOnCanvas(
  bv: Pick<BoardView, "scale" | "view">,
  tile: { x: number; y: number },
): { x: number; y: number } {
  const size = TILE_PX * bv.scale;
  return {
    x: Math.round((tile.x + 0.5 - bv.view.x) * size),
    y: Math.round((tile.y + 0.5 - bv.view.y) * size),
  };
}
