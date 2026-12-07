/** A scale this close to another is the same scale. */
const SCALE_EPSILON = 0.01;

/** What the board reports of its scale. */
export interface ZoomView {
  scale: number;
  fitScale: number;
  maxScale: number;
}

/**
 * Whether the board can zoom further `way`: in for a positive way, out for a
 * negative one. At the closest scale a zoom in moves nothing. A board not yet
 * reported can go either way.
 */
export function canZoomWay(view: ZoomView | null, way: number): boolean {
  if (way === 0) return false;
  if (view === null) return true;
  return way > 0
    ? view.scale < view.maxScale - SCALE_EPSILON
    : view.scale > view.fitScale + SCALE_EPSILON;
}
