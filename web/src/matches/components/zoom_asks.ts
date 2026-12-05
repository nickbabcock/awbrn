/** A scale this close to another is the same scale. */
const SCALE_EPSILON = 0.01;

/**
 * When the viewer last asked the board to zoom: a key, a button, a wheel or
 * a pinch. The board also changes scale on its own (to frame its opening, to
 * fit a screen whose pixel density changed, to give a finger big enough
 * tiles), and only a zoom somebody asked for is said.
 */
let zoomAskedAt = -Infinity;

/**
 * How long after a hand asks for a zoom the board's scale may start moving
 * for it. An ask the board never answers, a zoom key at the closest scale,
 * is forgotten after this, so it is not taken for a later zoom's.
 */
export const ZOOM_ASKED_MS = 1500;

/** What hears each ask as it is made. */
const askListeners = new Set<() => void>();

/** Note that the viewer asked the board to zoom. */
export function markZoomAsked(now = performance.now()): void {
  zoomAskedAt = now;
  for (const listener of askListeners) listener();
}

/** Hear each ask for a zoom as it is made, until the returned call. */
export function onZoomAsked(listener: () => void): () => void {
  askListeners.add(listener);
  return () => {
    askListeners.delete(listener);
  };
}

/**
 * Whether the viewer asked for a zoom within `withinMs` of `now`. The ask is
 * taken: one ask answers one zoom.
 */
function takeZoomAsk(withinMs: number, now: number): boolean {
  const isAsked = now - zoomAskedAt <= withinMs;
  zoomAskedAt = -Infinity;
  return isAsked;
}

/** What the board reports of its scale. */
export interface ZoomView {
  scale: number;
  fitScale: number;
  maxScale: number;
}

/**
 * Whether the board can zoom further `way`: in for a positive way, out for a
 * negative one. At the closest scale a zoom in moves nothing, and an ask for
 * it would only put the board's frame away for a zoom that never comes. A
 * board not yet reported can go either way.
 */
export function canZoomWay(view: ZoomView | null, way: number): boolean {
  if (way === 0) return false;
  if (view === null) return true;
  return way > 0
    ? view.scale < view.maxScale - SCALE_EPSILON
    : view.scale > view.fitScale + SCALE_EPSILON;
}

/**
 * Which settled scales are news. A scale is said once it holds still, and
 * only when the viewer asked for the zoom that moved it.
 *
 * A zoom is the viewer's when its first move comes within
 * {@link ZOOM_ASKED_MS} of an ask, and stays theirs until it settles. When
 * the board's limits change, at a new pixel ratio or a canvas of another
 * size, the board fits itself to them: that move is the board's, and an ask
 * still waiting, or a zoom of the viewer's not yet settled, is dropped with
 * it rather than lending its name to the refit.
 */
export class ZoomNews {
  private said: number | null = null;
  private limits: string | null = null;
  private isAsked = false;

  /** The board reported a view, or none once it has gone. */
  see(view: ZoomView | null, pixelRatio: number, now = performance.now()): void {
    if (view === null) {
      this.said = null;
      this.limits = null;
      this.isAsked = false;
      return;
    }
    const limits = `${view.fitScale}/${view.maxScale}/${pixelRatio}`;
    const isRefit = this.limits !== null && limits !== this.limits;
    this.limits = limits;
    // The opening scale is not news.
    if (this.said === null) {
      this.said = view.scale;
      return;
    }
    if (isRefit) {
      takeZoomAsk(0, now);
      this.isAsked = false;
      return;
    }
    if (view.scale !== this.said && takeZoomAsk(ZOOM_ASKED_MS, now)) this.isAsked = true;
  }

  /** The scale held still: the scale to say, or null when it is not news. */
  settle(scale: number): number | null {
    const isAsked = this.isAsked;
    this.isAsked = false;
    if (scale === this.said) return null;
    this.said = scale;
    return isAsked ? scale : null;
  }
}
