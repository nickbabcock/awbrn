import * as stylex from "@stylexjs/stylex";

/**
 * How an army's side of the match screen tightens, by the room it is given
 * itself: none of these overlap, and the default is a tall laptop's window.
 * The commander gives way first and the clock next, never a key.
 */
export const flankSize = stylex.defineConsts({
  /** A desk with room to spare: the same column, bigger. */
  wide: "@container flank (width >= 320px) and (height > 870px)",
  short: "@container flank (740px < height <= 870px)",
  shorter: "@container flank (500px <= height <= 740px)",
  /** A phone held sideways. */
  side: "@container flank (height < 500px)",
});
