export interface CanvasCourierDomSurface {
  canvas: HTMLCanvasElement;
}

export interface CanvasCourierSurface extends CanvasCourierDomSurface {
  offscreen: OffscreenCanvas;
  /**
   * A second canvas the same size as the first, drawn by the same worker,
   * when the host was asked for one. It takes no input of its own.
   */
  companion?: { canvas: HTMLCanvasElement; offscreen: OffscreenCanvas };
}

/**
 * Lays a surface's two canvases out: in one element, which the host puts in
 * its container in place of the lone canvas.
 */
export interface CanvasCourierCompanion {
  /** The element holding both canvases. Called once per surface. */
  frame(primary: HTMLCanvasElement, companion: HTMLCanvasElement): HTMLElement;
  /** The surface is gone. */
  dispose?(): void;
}
