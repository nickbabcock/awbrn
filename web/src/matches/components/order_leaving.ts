/**
 * Orders put away at once with the key that closes them, before the engine
 * has said they closed. They come back only on the engine's word that it
 * kept them, never on a clock: a worker that stalls still closes them, late.
 */
export interface Leaving<Orders> {
  /** The orders put away. Any others the engine offers are shown. */
  orders: Orders;
  /** Whether the engine took the dismissal and kept these orders open. */
  isKept: boolean;
}

/**
 * How `orders` stand: shown, put away, or back after the engine kept them,
 * shown again without taking the keyboard from where it went.
 */
export function leavingState<Orders>(
  leaving: Leaving<Orders> | null,
  orders: Orders,
): "shown" | "hidden" | "back" {
  if (leaving === null || leaving.orders !== orders) return "shown";
  return leaving.isKept ? "back" : "hidden";
}

/**
 * The engine's answer to a dismissal of `orders`. It is heard only for the
 * orders it was given on: orders it has since closed or replaced are not
 * brought back by a late answer about the old ones.
 */
export function settleLeaving<Orders>(
  leaving: Leaving<Orders> | null,
  orders: Orders,
  isKept: boolean,
): Leaving<Orders> | null {
  if (leaving === null || leaving.orders !== orders || leaving.isKept) return leaving;
  return isKept ? { orders, isKept: true } : leaving;
}
