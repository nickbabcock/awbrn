/** One tile of the 16px art at 3x: the step an army's ground is taken in. */
export const FRONT_TILE = 48;

/**
 * An army's ground as a `clip-path`: each row reaches so many tiles into the
 * map from the army's own edge. `--spare` is the room a wide window adds
 * behind it. `inset` takes tiles off every row, which leaves the front rank
 * to the darker layer under it.
 */
export function frontShape(
  reach: readonly number[],
  side: "near" | "far",
  { inset = 0, tile = FRONT_TILE }: { inset?: number; tile?: number } = {},
): string {
  const across = (tiles: number) => {
    const taken = Math.max(0, tiles - inset);
    // A row not taken stays empty behind the edge as well.
    const length = taken === 0 ? "0px" : `calc(var(--spare, 0px) + ${taken * tile}px)`;
    return side === "near" ? length : `calc(100% - ${length})`;
  };
  const edge = side === "near" ? "0px" : "100%";
  const steps = reach.flatMap((tiles, row) => [
    `${across(tiles)} ${row * tile}px`,
    `${across(tiles)} ${(row + 1) * tile}px`,
  ]);
  return `polygon(${edge} 0px, ${steps.join(", ")}, ${edge} ${reach.length * tile}px)`;
}

/**
 * The whole scale a map is drawn at behind a front: 3x, or more for one too
 * small to fill the ground between the armies.
 */
export function frontMapScale(width: number, height: number): number {
  return Math.max(3, Math.ceil(960 / (width * 16)), Math.ceil(540 / (height * 16)));
}

/**
 * The size a headline is set at so its longest line fits `room` pixels, in the
 * wide heavy face (about 0.72em a letter), but no smaller than `least`.
 */
export function fitHeadline(text: string, room: number, largest: number, least = 16): number {
  return Math.max(least, Math.min(largest, Math.floor(room / (Math.max(1, text.length) * 0.72))));
}
