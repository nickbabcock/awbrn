import * as stylex from "@stylexjs/stylex";

/** The match screen's sizes that the theme's spacing, radii and colors have no name for. */
export const matchLayout = stylex.defineConsts({
  /** The review foot under a replay's board. */
  footHeight: "56px",
  /** A key or a line a finger can hit: icon keys, board keys, the tile line. */
  target: "44px",
  /** A step key in the desktop review foot. */
  stepKey: "36px",
  /** A key in a phone's review bar. */
  dockKeyWidth: "64px",
  dockGlyph: "22px",
  /** The scale between the zoom keys (`2×`). */
  scaleReadout: "36px",
  /** A dot of the wait shown on the table. */
  dot: "8px",
  /** The map outside the locator's view, dimmed. */
  locatorDim: "color-mix(in srgb, var(--color-ink-950) 45%, transparent)",
});

/**
 * Marks the box a board's canvas is drawn in, so a ring over the box can show
 * that the canvas has the keyboard: the canvas is drawn edge to edge and has
 * no room for a ring of its own.
 */
export const boardCanvasMarker = stylex.defineMarker();

/** The match screen's type sizes. */
export const matchType = stylex.defineConsts({
  label: "12px",
  figure: "12.5px",
  note: "13px",
  detail: "13.5px",
  small: "14px",
  body: "15px",
});
