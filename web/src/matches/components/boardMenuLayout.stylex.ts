import * as stylex from "@stylexjs/stylex";

/** Geometry shared by the board menu variants. */
export const boardMenuLayout = stylex.defineConsts({
  actionInlineSize: "148px",
  // A menu of engagements is wider than a menu of words, but only by what a
  // sprite and a percentage need. The header's own unit sets the floor; past
  // it the menu is as wide as its widest row, so the figures keep the margin
  // the words do, up to the docked menu's width, where a long line wraps.
  actionForecastInlineSize: "192px",
  actionForecastFitInlineSize: "max-content",
  actionForecastMaxInlineSize: "min(296px, calc(100% - var(--spacing-4)))",
  actionRowSpaciousMinBlockSize: "48px",
  buildInlineSize: "232px",
  // On the board, as long as the window lets it be: a facility's whole list.
  buildListMaxBlockSize: "calc(100dvh - 48px)",
  // A menu on the board wears the width the docked menu had.
  anchoredInlineSize: "296px",
  buildMaxInlineSize: "calc(100% - var(--spacing-4))",
  sheetBorderRadius: "var(--radius-container) var(--radius-container) 0 0",
});

/** Marks a menu row, so its caret can follow the row's focus. */
export const menuRowMarker = stylex.defineMarker();
