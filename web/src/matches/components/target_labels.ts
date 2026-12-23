import type { BoardTileBox } from "#/matches/components/tile_placement.ts";

/** Something on the board to be placed, or kept clear, in surface pixels. */
export interface LabelBox {
  left: number;
  top: number;
  width: number;
  height: number;
}

/** The label's light edge, which stands outside its box. */
const EDGE = 2;

/** What it costs to cover a pixel of a unit or another label, and of the route. */
const UNIT_COST = 4;
const ROUTE_COST = 1;

/**
 * Where the forecasts of the targets in reach stand on the board, the aimed
 * target's plate first: against their own tile, where they cover the least of
 * the units, of the route and of each other. Only one whose target is off the
 * board has no place (null).
 */
export function placeLabels(
  targets: readonly BoardTileBox[],
  sizes: readonly { width: number; height: number }[],
  aimed: number | undefined,
  surface: { width: number; height: number },
  units: readonly BoardTileBox[],
  route: readonly BoardTileBox[] = [],
): (LabelBox | null)[] {
  const asBox = ({ left, top, size }: BoardTileBox) => ({ left, top, width: size, height: size });
  const kept = [...targets, ...units].map(asBox);
  const drawn = route.map(asBox);
  const placed: (LabelBox | null)[] = targets.map(() => null);
  const order = targets.map((_, index) => index).sort((a, b) => +(b === aimed) - +(a === aimed));
  for (const index of order) {
    const { left, top, size } = targets[index]!;
    const { width, height } = sizes[index]!;
    if (left + size < 0 || top + size < 0 || left > surface.width || top > surface.height) continue;
    const across = [left + (size - width) / 2, left + size + EDGE, left - width - EDGE];
    const down = [top + (size - height) / 2, top - height - EDGE, top + size + EDGE];
    let least = Infinity;
    // Beside the tile first, then at its corners.
    for (const [x, y] of SPOTS) {
      const box = {
        left: within(across[x]!, width, surface.width),
        top: within(down[y]!, height, surface.height),
        width,
        height,
      };
      const covered = (others: readonly (LabelBox | null)[]) =>
        others.reduce((sum, other) => sum + (other ? overlap(box, other) : 0), 0);
      const cost =
        UNIT_COST * (covered(kept) + covered(placed.with(index, null))) +
        ROUTE_COST * covered(drawn);
      if (cost < least) {
        placed[index] = box;
        least = cost;
      }
    }
  }
  return placed;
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
