import type { BoardView, ViewMover } from "#/wasm/awbrn_wasm.js";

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
