/** A tile on the board, in surface pixels: its top-left corner and its side. */
interface BoardTileBox {
  left: number;
  top: number;
  size: number;
}

/** Something on the board to be placed, or kept clear, in surface pixels. */
export interface LabelBox {
  left: number;
  top: number;
  width: number;
  height: number;
}

/** The label's light edge, which stands outside its box. */
const EDGE = 2;

/** What it costs to cover a pixel: of the unit in hand or its target, another unit, and the route. */
const HELD_COST = 100;
const UNIT_COST = 4;
const ROUTE_COST = 1;

/** Where a target's forecast covers the least of the board, or null for a target off it. */
export function placeLabel(
  target: BoardTileBox,
  { width, height }: { width: number; height: number },
  surface: { width: number; height: number },
  units: readonly BoardTileBox[],
  route: readonly BoardTileBox[] = [],
  inHand?: BoardTileBox,
): LabelBox | null {
  const { left, top, size } = target;
  if (left + size < 0 || top + size < 0 || left > surface.width || top > surface.height) {
    return null;
  }
  const across = [left + (size - width) / 2, left + size + EDGE, left - width - EDGE];
  const down = [top + (size - height) / 2, top - height - EDGE, top + size + EDGE];
  let placed: LabelBox | null = null;
  let least = Infinity;
  // Beside the tile first, then at its corners.
  for (const [x, y] of SPOTS) {
    const box = {
      left: within(across[x]!, width, surface.width),
      top: within(down[y]!, height, surface.height),
      width,
      height,
    };
    const covered = (tiles: readonly BoardTileBox[]) =>
      tiles.reduce(
        (sum, tile) =>
          sum +
          overlap(box, { left: tile.left, top: tile.top, width: tile.size, height: tile.size }),
        0,
      );
    const cost =
      HELD_COST * covered(inHand ? [target, inHand] : [target]) +
      UNIT_COST * covered(units) +
      ROUTE_COST * covered(route);
    if (cost < least) {
      placed = box;
      least = cost;
    }
  }
  return placed;
}

/**
 * The corner where a box covers least of what is kept clear: the first of top left, top right,
 * bottom left and bottom right among equals.
 */
export function clearCorner(
  { width, height }: { width: number; height: number },
  surface: { width: number; height: number },
  kept: readonly LabelBox[],
): number {
  const covered = [0, 1, 2, 3].map((corner) => {
    const box = {
      left: corner % 2 === 0 ? EDGE : surface.width - width - EDGE,
      top: corner < 2 ? EDGE : surface.height - height - EDGE,
      width,
      height,
    };
    return kept.reduce((sum, other) => sum + overlap(box, other), 0);
  });
  return covered.indexOf(Math.min(...covered));
}

/** A tile's eight neighbors, as places in `across` and `down`: middle, one side, the other. */
const SPOTS = [
  [0, 1],
  [0, 2],
  [1, 0],
  [2, 0],
  [1, 1],
  [2, 1],
  [1, 2],
  [2, 2],
] as const;

function within(at: number, length: number, room: number): number {
  return Math.round(Math.max(EDGE, Math.min(at, room - length - EDGE)));
}

function overlap(a: LabelBox, b: LabelBox): number {
  const across = Math.min(a.left + a.width, b.left + b.width) - Math.max(a.left, b.left);
  const down = Math.min(a.top + a.height, b.top + b.height) - Math.max(a.top, b.top);
  return across > 0 && down > 0 ? across * down : 0;
}
