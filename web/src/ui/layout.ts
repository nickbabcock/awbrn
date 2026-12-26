/** A phone on its side, as `pageLayout.sidewaysMedia` says it, for `matchMedia`. */
export const SIDEWAYS_QUERY = "(orientation: landscape) and (height < 500px) and (width >= 480px)";

/** An upright phone, as `pageLayout.uprightPhoneMedia` says it, for `matchMedia`. */
export const UPRIGHT_PHONE_QUERY =
  "(width <= 720px) and (orientation: portrait), (width <= 720px) and (height >= 500px), (width < 480px)";
