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

/** What it costs to cover a pixel: of a label, whose figure is lost, a unit, and the route. */
const LABEL_COST = 100;
const UNIT_COST = 4;
const ROUTE_COST = 1;

/**
 * Where the forecasts stand on the board, the aimed target's first, each where it covers the
 * least. Null for a target off the board.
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
        LABEL_COST * covered(placed.with(index, null)) +
        UNIT_COST * covered(kept) +
        ROUTE_COST * covered(drawn);
      if (cost < least) {
        placed[index] = box;
        least = cost;
      }
    }
  }
  return placed;
}

/** The readout's room to the board's edge. */
const CORNER_GAP = 8;

/**
 * The corner where a box covers nothing that is kept clear: the one it is in while it can stay,
 * else the first of bottom left, bottom right, top left and top right. -1 where every one is taken.
 */
export function freeCorner(
  current: number,
  { width, height }: { width: number; height: number },
  surface: { width: number; height: number },
  kept: readonly LabelBox[],
): number {
  const isFree = (corner: number) => {
    const box = {
      left: corner % 2 === 0 ? CORNER_GAP : surface.width - width - CORNER_GAP,
      top: corner < 2 ? surface.height - height - CORNER_GAP : CORNER_GAP,
      width,
      height,
    };
    return kept.every((other) => overlap(box, other) === 0);
  };
  return [current, 0, 1, 2, 3].find(isFree) ?? -1;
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
