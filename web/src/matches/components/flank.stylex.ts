import * as stylex from "@stylexjs/stylex";

/**
 * How an army's side of the match screen tightens, by the room it is given
 * itself. The default is a tall laptop's window, and one property names only
 * sizes that do not overlap: `shorter`, or its parts. The commander gives
 * way first and the clock next, never a key.
 */
export const flankSize = stylex.defineConsts({
  /** A desk with room to spare: the same column, bigger. */
  wide: "@container flank (width >= 320px) and (height > 870px)",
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
