import { css } from "#styled/css";

/** A row of a menu: its icon, its words, and what it may end on. */
export const menuRow = css.raw({
  display: "grid",
  gridTemplateColumns: "20px minmax(0, 1fr) auto",
  alignItems: "center",
  gap: "2",
  inlineSize: "100%",
  minBlockSize: { base: "48px", _coarse: "56px" },
  paddingBlock: "2",
  paddingInline: "4.5",
  borderStyle: "none",
  backgroundColor: { base: "sheet", _hover: "paper.well", _active: "paper.well" },
  color: "inherit",
  fontSize: { base: "15", _coarse: "18" },
  fontWeight: "650",
  textAlign: "start",
  cursor: "pointer",
  transitionProperty: "background-color",
  transitionDuration: { base: "90ms", _reducedMotion: "0s" },
  transitionTimingFunction: "step",
});

export const menuRowIcon = css.raw({
  display: "inline-grid",
  placeItems: "center",
  color: "text.secondary",
});
