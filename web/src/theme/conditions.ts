/** `_phone`, `_hover` and the rest, in `css()`. Later queries win over earlier ones that overlap. */
export const conditions = {
  // The page. A page sets its rail beside its main column from 1181px.
  desktop: "@media (min-width: 1181px)",
  belowRail: "@media (max-width: 1180px)",
  tablet: "@media (min-width: 721px) and (max-width: 1180px)",
  /** Where a wide modal sheet has room for two columns. */
  wideSheet: "@media (min-width: 960px)",
  phone: "@media (max-width: 720px)",
  /** The narrowest phones, about 360px wide, where a row of figures is tight. */
  narrowPhone: "@media (max-width: 379px)",
  /** A laptop's height, where the map editor's rail tightens. */
  short: "@media (max-height: 820px)",

  // A phone, split three ways that never overlap and leave no gap: upright; on
  // its side as narrow as a phone, with the tab bar; and wider, without it. A
  // window under 480px wide is no phone on its side but a corner of a screen,
  // or a page zoomed far in, so it is laid out upright.
  upright:
    "@media (width <= 720px) and (orientation: portrait), (width <= 720px) and (height >= 500px), (width < 480px)",
  sidewaysNarrow:
    "@media (orientation: landscape) and (height < 500px) and (480px <= width <= 720px)",
  sidewaysWide: "@media (orientation: landscape) and (height < 500px) and (width > 720px)",
  /** Either of the two on its side. */
  sideways: "@media (orientation: landscape) and (height < 500px) and (width >= 480px)",

  // Where one screen's own parts stop fitting.
  /** The landing page beside its match, on a tablet that is not a phone on its side. */
  tallTablet: "@media (721px <= width <= 1180px) and (height >= 500px)",
  /** The watched match loses the panel beside it. */
  noWatchPanel: "@media (width <= 1180px) or (height < 500px)",
  /** The front line has no room for the plate between the armies. */
  noFrontPlate: "@media (max-width: 1399px)",
  /** And past it, room to spare. */
  wideFront: "@media (min-width: 1400px)",
  /** The top bar drops its lesser links. */
  narrowTopBar: "@media (max-width: 940px)",
  narrowCalculator: "@media (max-width: 559px)",
  shortCalculator: "@media (max-height: 799px)",

  // How an army's side of the match tightens, by its own room. One property
  // names only sizes that do not overlap. The commander gives way first and the
  // clock next, never a key.
  flankWide: "@container flank (width >= 370px) and (height > 980px)",
  flankShort: "@container flank (740px < height <= 870px)",
  flankShorter: "@container flank (500px <= height <= 740px)",
  /** `flankShorter` with the width for a picture beside the clock, and without. */
  flankShorterRoomy: "@container flank (width >= 250px) and (500px <= height <= 740px)",
  flankShorterNarrow: "@container flank (width < 250px) and (640px < height <= 740px)",
  /** And with the height for neither. */
  flankShorterNarrowLow: "@container flank (width < 250px) and (500px <= height <= 640px)",
  /** Too narrow for two keys side by side. */
  flankNarrowKeys: "@container flank (width < 230px)",
  /** A phone held sideways. */
  flankSide: "@container flank (height < 500px)",

  /** A screen at 125%, where a CSS pixel is not whole device pixels. */
  scaled125: "@media (min-resolution: 1.24dppx) and (max-resolution: 1.26dppx)",
  coarse: "@media (pointer: coarse)",
  reducedMotion: "@media (prefers-reduced-motion: reduce)",

  // Hover tones live only where the pointer can hover, so a tap never leaves
  // one behind; pair each with the same tone on `_active` for touch.
  canHover: "@media (hover: hover)",
  // A disabled control answers neither.
  hover: {
    "@media (hover: hover)": { "&:hover:not(:where(:disabled, [aria-disabled=true]))": "@slot" },
  },
  // Twice, to outrank the hover of the same press, whose query comes later.
  active: "&:active:active:not(:where(:disabled, [aria-disabled=true]))",
  focus: "&:focus",
  focusVisible: "&:focus-visible",
  /** An Ark control whose hidden input has the focus from the keyboard. */
  partFocusVisible: "&[data-focus-visible]",
  /** A field's box, for the input inside it. */
  inputFocus: "&:has(input:focus, textarea:focus)",
  inputOff: "&:has(input:disabled)",
  disabled: "&:is(:disabled, [aria-disabled=true], [data-disabled])",
  empty: "&:empty",
  firstChild: "&:first-child",
  before: "&::before",
  after: "&::after",
  open: "&[data-state=open]",
  closed: "&[data-state=closed]",
  checked: "&[data-state=checked]",
  highlighted: "&[data-highlighted]",
  /** The shell around a screen that asked for less of it (`ShellMode`). */
  taskShell: "&:has([data-shell-mode=task])",
  pushedShell: "&:has([data-shell-mode=pushed])",
  /** An element that names an army only sometimes, while it names none. */
  noArmy: "&:not([data-army])",
  /** Under a front whose next press (`data-go`) is pointed at. */
  goPointed: ":has([data-go]:hover, [data-go]:focus-visible) &",
  /** A menu row's own parts, while the row has the focus or the pointer. */
  menuRowFocus: "[data-menu-row]:focus &",
  menuRowHover: { "@media (hover: hover)": { "[data-menu-row]:hover &": "@slot" } },
  /** Beside a board whose canvas has the keyboard. */
  boardFocus: "[data-board-canvas]:has(canvas:focus-visible) ~ &",
  /** A row whose stretched link (`data-row-link`) has the focus. */
  rowLinkFocus: "&:has([data-row-link]:focus-visible)",
} as const;
