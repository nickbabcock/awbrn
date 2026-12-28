import { css } from "#styled/css";

/**
 * A row that is one link: `rowLink` (with `data-row-link`) spreads the link
 * over the row, and `linkedRow` wears that link's focus ring.
 */
export const rowLink = css.raw({
  outlineStyle: "none",
  _after: { content: '""', position: "absolute", inset: "0" },
});
export const linkedRow = css.raw({
  position: "relative",
  outlineColor: "mark",
  outlineOffset: "calc(-1 * 2px)",
  outlineStyle: { base: "none", _rowLinkFocus: "solid" },
  outlineWidth: "2px",
  backgroundColor: { _hover: "paper", _active: "paper" },
});
