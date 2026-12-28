// Media queries for `matchMedia`, as the conditions of the same names say them in
// styles (`src/theme/conditions.ts`).

export const PHONE_QUERY = "(max-width: 720px)";

export const SIDEWAYS_QUERY = "(orientation: landscape) and (height < 500px) and (width >= 480px)";

export const UPRIGHT_PHONE_QUERY =
  "(width <= 720px) and (orientation: portrait), (width <= 720px) and (height >= 500px), (width < 480px)";
