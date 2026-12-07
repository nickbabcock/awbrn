import type { BoardView, ViewMover } from "#/wasm/awbrn_wasm.js";

/**
 * Whether the camera zooms: the scale changes under way, so anything placed
 * from the view the page last heard of stands around a map the canvas has
 * already left.
 */
export function isZooming(view: BoardView | null): boolean {
  return view?.motion?.zooming ?? false;
}

/** The scale the camera rests at, and who chose it. */
export interface RestingScale {
  scale: number;
  scaledBy: ViewMover;
}

/**
 * The scale the camera rests at, or null while anything moves it, a slide
 * or a drag included, or with no board.
 */
export function restingScale(view: BoardView | null): RestingScale | null {
  if (view === null || (view.motion ?? null) !== null) return null;
  return { scale: view.scale, scaledBy: view.scaledBy };
}
