export const TWO_COLUMN_GRID_MIN_WIDTH = 320;

/** Pixel-backed sizes required by sprite and portrait component APIs. */
export const ROSTER_MEDIA_SIZE = {
  crest: 24,
  portrait: 36,
} as const;

/** Pixel-backed design tokens required by the match report's sprite component APIs. */
export const MATCH_REPORT_MEDIA_SIZE = {
  crest: 20,
  portrait: 40,
} as const;

/** A phone, as `pageLayout.phoneMedia` says it, for `matchMedia`. */
export const PHONE_QUERY = "(max-width: 720px)";

/** A phone on its side, as `pageLayout.sidewaysMedia` says it, for `matchMedia`. */
export const SIDEWAYS_QUERY = "(orientation: landscape) and (height < 500px) and (width >= 480px)";

/** An upright phone, as `pageLayout.uprightPhoneMedia` says it, for `matchMedia`. */
export const UPRIGHT_PHONE_QUERY =
  "(width <= 720px) and (orientation: portrait), (width <= 720px) and (height >= 500px), (width < 480px)";
