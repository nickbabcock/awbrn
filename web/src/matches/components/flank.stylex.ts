import * as stylex from "@stylexjs/stylex";

/**
 * How an army's side tightens, by its own room. One property names only sizes that do not
 * overlap. The commander gives way first and the clock next, never a key.
 */
export const flankSize = stylex.defineConsts({
  /** A desk with room to spare: the same column, bigger. */
  wide: "@container flank (width >= 370px) and (height > 980px)",
  short: "@container flank (740px < height <= 870px)",
  shorter: "@container flank (500px <= height <= 740px)",
  /** `shorter` with the width for a picture beside the clock, and without: there it stands over it. */
  shorterRoomy: "@container flank (width >= 250px) and (500px <= height <= 740px)",
  shorterNarrow: "@container flank (width < 250px) and (640px < height <= 740px)",
  /** And with the height for neither. */
  shorterNarrowLow: "@container flank (width < 250px) and (500px <= height <= 640px)",
  /** A phone held sideways. */
  side: "@container flank (height < 500px)",
});
