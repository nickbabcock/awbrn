/** Which edge of the screen an army's ground comes from: the side it stands on. */
export type FrontSide = "near" | "far";

/** The area a front crosses, in CSS pixels, and the tile it is taken in. */
export interface FrontArea {
  width: number;
  height: number;
  tile: number;
}

/** How many tiles each row of a front hangs back behind its point. */
const LAG = [0, 0, 1, 2, 2, 3, 3, 2, 1, 1, 0, 0, 1, 1, 2, 3, 3, 2, 2, 1];
/** The most a row hangs back: a front this far past an edge has taken all of it. */
export const FRONT_LAG = Math.max(...LAG);

/**
 * The ground behind a front as a `clip-path`. The front's point stands `front`
 * tiles in from the army's own edge, and holds all behind it, or a band
 * `depth` tiles deep. Every shape of one area has the same corners, so one
 * steps into another a whole tile at a time.
 */
export function frontGround(
  { width, height, tile }: FrontArea,
  side: FrontSide,
  front: number,
  { depth, lagFrom = 0 }: { depth?: number; lagFrom?: number } = {},
): string {
  const rows = Math.ceil(height / tile);
  const at = (tiles: number) => {
    const across = tiles * tile;
    return `${side === "near" ? across : width - across}px`;
  };
  const lead: string[] = [];
  const trail: string[] = [];
  for (let row = 0; row < rows; row += 1) {
    const reach = front - LAG[(row + lagFrom) % LAG.length]!;
    // All of it is held from the edge, which is as far back as no row shows.
    const back = depth === undefined ? -2 * FRONT_LAG : reach - depth;
    lead.push(`${at(reach)} ${row * tile}px`, `${at(reach)} ${(row + 1) * tile}px`);
    trail.unshift(`${at(back)} ${(row + 1) * tile}px`, `${at(back)} ${row * tile}px`);
  }
  return `polygon(${[...lead, ...trail].join(", ")})`;
}

/** Where a front stands as it moves: `at` runs from 0 to 1 over its length. */
export interface FrontStop {
  at: number;
  front: number;
}

/** A front's way as keyframes, a step for each tile it crosses. */
export function frontKeyframes(
  stops: readonly FrontStop[],
  shape: (front: number) => string,
): Keyframe[] {
  return stops.map(({ at, front }, index) => {
    const tiles = Math.abs((stops[index + 1]?.front ?? front) - front);
    return {
      offset: at,
      clipPath: shape(front),
      easing: tiles === 0 ? "linear" : `steps(${tiles})`,
    };
  });
}

/** Out, held, and back: a power's ground, and words that stand on some. */
export function advanceAndHold(front: number): FrontStop[] {
  return [
    { at: 0, front: 0 },
    { at: 0.2, front },
    { at: 0.55, front },
    { at: 0.92, front: 0 },
    { at: 1, front: 0 },
  ];
}

/**
 * The tile a front is taken in over a board at `scale`: the board's own, or
 * so many of them, where the whole map is shown and a tile is a few pixels.
 */
export function frontTile(scale: number | null): number {
  const tile = 16 * (scale ?? 3);
  return tile * Math.max(1, Math.ceil(32 / tile));
}
