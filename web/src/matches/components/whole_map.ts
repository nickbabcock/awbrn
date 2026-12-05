/** A scale this close to another is the same scale. */
export const SCALE_EPSILON = 0.01;

/** What of the engine's view the whole map's keys read. */
interface WholeMapView {
  wholeMap: boolean;
  wholeMapAsks: number;
}

/**
 * Whether the whole map shows, as the keys that open it and go Back read it.
 *
 * The engine says whether the whole map is open (`BoardView.wholeMap`), and
 * closes it however the camera leaves it: Back, a zoom key, a wheel, a pinch
 * or a tap that jumps. A press waits some frames for that answer, and the key
 * reads as pressed from the press on: `asked` is the engine's count of asks
 * when it was pressed, held until the engine has taken the ask (see
 * `isStillAsking`), or the player goes Back.
 */
export function isWholeMapShowing(bv: WholeMapView | null, asked: number | null): boolean {
  return asked !== null || (bv?.wholeMap ?? false);
}

/**
 * Whether a press of Whole map, made when the engine had counted `asked`
 * asks, still waits for the engine. The engine counts each ask it takes, so
 * the wait ends once its count passes `asked`, even when a zoom in the same
 * frame closed the whole map again; and it ends when the board goes.
 */
export function isStillAsking(asked: number | null, bv: WholeMapView | null): boolean {
  return asked !== null && bv !== null && bv.wholeMapAsks <= asked;
}
