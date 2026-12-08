/** A side of the board's box. */
export type BoardSide = "left" | "right" | "top" | "bottom";

/** A side fades once more than this much map, in tiles, lies past it. */
export const FADE_AFTER_TILES = 0.5;

/**
 * Which sides of the board's box fade: those with more map past them, or the
 * overhang row above the first tile row, by more than half a tile. A view that
 * has come to the map's edge, all but a sliver, or past it by the room the
 * board's frame takes there, has no more to lead the eye to, and a fade there
 * would only dim the edge column it shows. The view and the map are in tiles.
 */
export function fadedSides(
  view: { x: number; y: number; width: number; height: number },
  map: { width: number; height: number },
): Record<BoardSide, boolean> {
  return {
    left: view.x > FADE_AFTER_TILES,
    right: map.width - view.x - view.width > FADE_AFTER_TILES,
    top: view.y + 1 > FADE_AFTER_TILES,
    bottom: map.height - view.y - view.height > FADE_AFTER_TILES,
  };
}

/** How one side's fade is drawn: shown or not, and whether it eases. */
export type FadeLook = "shown" | "hidden" | "gone";

/**
 * How each side's fade is drawn while the fades may be away (`isAway`):
 * the fades stand at the box's edges, not on the map, so only whether a side
 * fades can be stale. A side that fades as it did when the fades went away
 * holds steady through the settle; one whose state changed meanwhile is gone
 * at once, and eases to its new state once they come back. Out of a settle,
 * each side shows its state, easing between the two.
 */
export function fadeLooks(
  now: Record<BoardSide, boolean>,
  before: Record<BoardSide, boolean> | null,
  isAway: boolean,
): Record<BoardSide, FadeLook> {
  const look = (side: BoardSide): FadeLook =>
    isAway && before !== null && before[side] !== now[side]
      ? "gone"
      : now[side]
        ? "shown"
        : "hidden";
  return { left: look("left"), right: look("right"), top: look("top"), bottom: look("bottom") };
}

/** Whether two sets of faded sides are the same. */
export function sameSides(
  a: Record<BoardSide, boolean> | null,
  b: Record<BoardSide, boolean> | null,
): boolean {
  if (a === null || b === null) return a === b;
  return a.left === b.left && a.right === b.right && a.top === b.top && a.bottom === b.bottom;
}
