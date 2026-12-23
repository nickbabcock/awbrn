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

/**
 * Where the forecasts of the targets in reach stand on the board. The aimed
 * target's plate goes first and always has a place, at a corner of its tile.
 * Every other label stands against its own tile where it covers no target and
 * no other label, and is left out (null) where it has no such place: the list
 * says it. Both keep off the tile the unit fires from while they can.
 */
export function placeLabels(
  targets: readonly BoardTileBox[],
  sizes: readonly { width: number; height: number }[],
  aimed: number | undefined,
  surface: { width: number; height: number },
  keepClear: readonly BoardTileBox[] = [],
): (LabelBox | null)[] {
  const tiles = [...targets, ...keepClear].map(({ left, top, size }) => ({
    left,
    top,
    width: size,
    height: size,
  }));
  // The unit fires from one of the tiles beside the aimed target.
  const at = aimed === undefined ? undefined : tiles[aimed];
  const firing = at
    ? [
        { ...at, left: at.left - at.width },
        { ...at, left: at.left + at.width },
        { ...at, top: at.top - at.height },
        { ...at, top: at.top + at.height },
      ]
    : [];
  const placed: (LabelBox | null)[] = targets.map(() => null);
  const order = targets.map((_, index) => index).sort((a, b) => +(b === aimed) - +(a === aimed));
  for (const index of order) {
    const { left, top, size } = targets[index]!;
    const { width, height } = sizes[index]!;
    if (left + size < 0 || top + size < 0 || left > surface.width || top > surface.height) continue;
    const isPlate = index === aimed;
    const before = { left: left - width - EDGE, top: top - height - EDGE };
    const after = { left: left + size + EDGE, top: top + size + EDGE };
    const middle = {
      left: left + (size - width) / 2,
      top: top + (size - height) / 2,
    };
    const spots = isPlate
      ? [
          { left: after.left, top: before.top },
          { left: before.left, top: before.top },
          { left: after.left, top: after.top },
          { left: before.left, top: after.top },
        ]
      : [
          { left: middle.left, top: before.top },
          { left: middle.left, top: after.top },
          { left: after.left, top: middle.top },
          { left: before.left, top: middle.top },
        ];
    const others = [...tiles, ...placed.filter((each) => each !== null)];
    let best: LabelBox | null = null;
    let least = Infinity;
    for (const spot of spots) {
      const box = {
        left: within(spot.left, width, surface.width),
        top: within(spot.top, height, surface.height),
        width,
        height,
      };
      const covered = others.reduce((sum, other) => sum + overlap(box, other), 0);
      if (covered > 0 && !isPlate) continue;
      const cost = covered + firing.reduce((sum, beside) => sum + overlap(box, beside), 0);
      if (cost < least) {
        best = box;
        least = cost;
      }
    }
    placed[index] = best;
  }
  return placed;
}

function within(at: number, length: number, room: number): number {
  return Math.round(Math.max(EDGE, Math.min(at, room - length - EDGE)));
}

function overlap(a: LabelBox, b: LabelBox): number {
  const across = Math.min(a.left + a.width, b.left + b.width) - Math.max(a.left, b.left);
  const down = Math.min(a.top + a.height, b.top + b.height) - Math.max(a.top, b.top);
  return across > 0 && down > 0 ? across * down : 0;
}
