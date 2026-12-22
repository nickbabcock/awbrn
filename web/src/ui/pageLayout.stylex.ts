import * as stylex from "@stylexjs/stylex";

/**
 * The page frame every screen shares. Structural widths are the one place raw
 * px belongs; everything inside a page uses the spacing scale.
 */
export const pageLayout = stylex.defineConsts({
  standardWidth: "1240px",
  /** Content width; the gutters sit outside it. */
  narrowWidth: "880px",
  railWidth: "392px",
  /** A player profile's rail: Ongoing and COs. */
  profileRailWidth: "380px",
  gutterDesktop: "32px",
  gutterPhone: "16px",
  /**
   * A notched phone held sideways is desktop-wide, with its camera housing in
   * one side inset. A gutter is never narrower than the inset on its side.
   */
  safeInsetLeft: "env(safe-area-inset-left, 0px)",
  safeInsetRight: "env(safe-area-inset-right, 0px)",
  topBarHeight: "56px",
  topBarHeightPhone: "52px",
  tabBarHeight: "64px",
  /** The phone's tab bar stands over the page (`TabBar`). */
  tabBarLayer: 40,
  /**
   * What stands over the tab bar while it is up: orders at the foot of a
   * phone's page, which a sheet would have covered the tab bar for.
   */
  overTabBarLayer: 41,
  /** Where a page sets its rail beside its main column. */
  desktopMedia: "@media (min-width: 1181px)",
  belowRailMedia: "@media (max-width: 1180px)",
  tabletMedia: "@media (min-width: 721px) and (max-width: 1180px)",
  phoneMedia: "@media (max-width: 720px)",
  /** The narrowest phones, about 360px wide, where a row of figures is tight. */
  narrowestPhoneMedia: "@media (max-width: 379px)",
  /**
   * A phone, split three ways that never overlap and leave no gap, for a
   * style that differs between them (StyleX does not keep overlapping
   * queries in the order they are written): on its side, shorter than
   * 500px, as narrow as a phone, with the tab bar, or wider, without it; and
   * upright, which is any other phone width. A window under 480px wide is no
   * phone on its side but a corner of a screen, or a page zoomed far in: it
   * has no width to share, so it is laid out upright.
   */
  uprightPhoneMedia:
    "@media (width <= 720px) and (orientation: portrait), (width <= 720px) and (height >= 500px), (width < 480px)",
  sidewaysPhoneMedia:
    "@media (orientation: landscape) and (height < 500px) and (480px <= width <= 720px)",
  sidewaysWidePhoneMedia:
    "@media (orientation: landscape) and (height < 500px) and (width > 720px)",
  coarseMedia: "@media (pointer: coarse)",
  /** A laptop's height, where the map editor's rail tightens. */
  shortMedia: "@media (max-height: 820px)",
  /**
   * A match rail too short for two army cards, a replay's viewpoint, the view
   * block and a line of the log as they stand: the cards tighten.
   */
  railShortMedia: "@media (max-height: 940px)",
  /**
   * Shorter still, a laptop at 125%: the view block folds its minimap away,
   * and the rail's blocks and the cards' figures tighten.
   */
  railShorterMedia: "@media (max-height: 780px)",
  /**
   * Hover tones live only under this, so a tap never leaves one behind; pair
   * each with the same tone on `:active` for touch.
   */
  hoverMedia: "@media (hover: hover)",
  reducedMotionMedia: "@media (prefers-reduced-motion: reduce)",
});
