import type { CanvasCourierDomSurface } from "./types";
import { SharedCanvasEventAction, createSharedCanvasInputQueue } from "./ring_buffer";
import type {
  CanvasSize,
  ClientPoint,
  SharedCanvasInputConfig,
  SharedCanvasInputQueue,
} from "./ring_buffer";

// Cached feature detection - Safari does not support devicePixelContentBoxSize.
// See https://bugs.webkit.org/show_bug.cgi?id=219005
const SUPPORTS_DEVICE_PIXEL_CONTENT_BOX =
  typeof ResizeObserverEntry !== "undefined" &&
  "devicePixelContentBoxSize" in ResizeObserverEntry.prototype;

export function canvasPhysicalSize(
  cssWidth: number,
  cssHeight: number,
  scaleFactor: number,
  reportedDevicePixels?: { inlineSize: number; blockSize: number },
): CanvasSize {
  const expectedWidth = Math.floor(cssWidth * scaleFactor);
  const expectedHeight = Math.floor(cssHeight * scaleFactor);
  const reportedIsPlausible =
    reportedDevicePixels !== undefined &&
    Math.abs(reportedDevicePixels.inlineSize - expectedWidth) <= 1 &&
    Math.abs(reportedDevicePixels.blockSize - expectedHeight) <= 1;

  return {
    width: reportedIsPlausible ? reportedDevicePixels.inlineSize : expectedWidth,
    height: reportedIsPlausible ? reportedDevicePixels.blockSize : expectedHeight,
    scaleFactor,
  };
}

export class CanvasCourierTransport {
  private activeSurface: CanvasCourierDomSurface | undefined;
  private attachmentAbortController: AbortController | undefined;
  private canvasSize: CanvasSize | undefined;
  /** Where the canvas stands while a press is held, for the attached surface. */
  private pressOrigin: PressOrigin | undefined;
  // Lazily initialized on first attachSurface so that constructing a
  // CanvasCourierTransport is safe during server-side rendering.
  private _inputQueue: SharedCanvasInputQueue | undefined;
  private resizeObserver: ResizeObserver | undefined;

  private get inputQueue(): SharedCanvasInputQueue {
    this._inputQueue ??= createSharedCanvasInputQueue();
    return this._inputQueue;
  }

  get inputConfig(): SharedCanvasInputConfig {
    return this.inputQueue.config;
  }

  currentSize(): CanvasSize {
    if (!this.canvasSize) {
      throw new Error("Canvas Courier transport size is not initialized yet.");
    }

    return this.canvasSize;
  }

  measureSurface(surface: CanvasCourierDomSurface): CanvasSize {
    const bounds = surface.canvas.getBoundingClientRect();
    const scaleFactor = window.devicePixelRatio;
    const width = bounds.width || surface.canvas.width;
    const height = bounds.height || surface.canvas.height;
    return {
      width: Math.floor(width * scaleFactor),
      height: Math.floor(height * scaleFactor),
      scaleFactor,
    };
  }

  attachSurface(surface: CanvasCourierDomSurface): void {
    this.releaseSurfaceBindings();
    this.activeSurface = surface;

    const abortController = new AbortController();
    const listenerOptions = { signal: abortController.signal } as const;

    this.attachmentAbortController = abortController;
    this.syncSurfaceSize(surface);
    surface.canvas.style.touchAction = "none";

    // Where the canvas stands while a press is held, so a drag's moves are
    // placed without laying the page out (see `PressOrigin`).
    const origin = new PressOrigin(() => {
      const bounds = surface.canvas.getBoundingClientRect();
      return {
        x: bounds.left + surface.canvas.clientLeft,
        y: bounds.top + surface.canvas.clientTop,
      };
    });
    this.pressOrigin = origin;
    const invalidateOrigin = () => origin.invalidate();
    // Scrolls of the page and of anything the canvas sits in, which do not
    // bubble.
    document.addEventListener("scroll", invalidateOrigin, {
      capture: true,
      passive: true,
      signal: abortController.signal,
    });
    window.addEventListener("resize", invalidateOrigin, listenerOptions);
    document.addEventListener("fullscreenchange", invalidateOrigin, listenerOptions);
    this.watchDevicePixelRatio(invalidateOrigin, abortController.signal);

    surface.canvas.addEventListener(
      "keydown",
      (event) => {
        if (isPageKey(event)) return;
        if (boardOwnsKey(event)) {
          event.preventDefault();
        }
        this.inputQueue.writer.enqueueKeyboard(event);
      },
      listenerOptions,
    );

    surface.canvas.addEventListener(
      "keyup",
      (event) => {
        if (isPageKey(event)) return;
        this.inputQueue.writer.enqueueKeyboard(event);
      },
      listenerOptions,
    );

    surface.canvas.addEventListener(
      "focus",
      () => {
        this.inputQueue.writer.enqueueFocus(performance.now());
      },
      listenerOptions,
    );

    surface.canvas.addEventListener(
      "blur",
      () => {
        this.inputQueue.writer.enqueueBlur(performance.now());
      },
      listenerOptions,
    );

    document.addEventListener(
      "visibilitychange",
      () => {
        this.inputQueue.writer.enqueueVisibility(document.hidden);
      },
      listenerOptions,
    );

    surface.canvas.addEventListener(
      "pointermove",
      (event) => {
        const at = origin.current();
        const coalesced = event.getCoalescedEvents();
        if (coalesced.length === 0) {
          this.inputQueue.writer.enqueuePointer(event, SharedCanvasEventAction.Move, at);
        } else {
          for (const e of coalesced) {
            this.inputQueue.writer.enqueuePointer(e, SharedCanvasEventAction.Move, at);
          }
        }
      },
      listenerOptions,
    );

    surface.canvas.addEventListener(
      "pointerdown",
      (event) => {
        // A press gives the board the keyboard without the keyboard's ring.
        // Focus moved by a script inherits the ring from the element it left,
        // so a Tab to a page key and then a drag on the board would ring it.
        surface.canvas.focus({ preventScroll: true, focusVisible: false });
        surface.canvas.setPointerCapture(event.pointerId);
        origin.press(event.pointerId);
        this.inputQueue.writer.enqueuePointer(
          event,
          SharedCanvasEventAction.Down,
          origin.current(),
        );
      },
      listenerOptions,
    );

    surface.canvas.addEventListener(
      "pointerup",
      (event) => {
        // A release commits a tap or a drop, and a canvas moved by this
        // frame's layout has not told the origin yet: it is read afresh.
        origin.invalidate();
        this.inputQueue.writer.enqueuePointer(event, SharedCanvasEventAction.Up, origin.current());
        origin.release(event.pointerId);
      },
      listenerOptions,
    );

    surface.canvas.addEventListener(
      "pointerleave",
      (event) => {
        this.inputQueue.writer.enqueuePointerLeave(event, origin.current());
      },
      listenerOptions,
    );

    surface.canvas.addEventListener(
      "pointercancel",
      (event) => {
        origin.invalidate();
        this.inputQueue.writer.enqueuePointerLeave(event, origin.current());
        origin.release(event.pointerId);
      },
      listenerOptions,
    );

    // A press the canvas lost without a release, which it would otherwise
    // hold for good.
    surface.canvas.addEventListener(
      "lostpointercapture",
      (event) => {
        origin.release(event.pointerId);
      },
      listenerOptions,
    );

    surface.canvas.addEventListener(
      "wheel",
      (event) => {
        event.preventDefault();
        this.inputQueue.writer.enqueueWheel(event);
      },
      { signal: abortController.signal, passive: false },
    );

    this.resizeObserver = new ResizeObserver((entries) => {
      const entry = entries[0];
      if (!entry) {
        return;
      }

      const scaleFactor = window.devicePixelRatio;
      const rect = entry.contentRect;
      const devicePixels = SUPPORTS_DEVICE_PIXEL_CONTENT_BOX
        ? entry.devicePixelContentBoxSize[0]
        : undefined;
      const nextSize = canvasPhysicalSize(rect.width, rect.height, scaleFactor, devicePixels);

      // Keep the last size while the canvas is outside the document.
      if (nextSize.width === 0 || nextSize.height === 0) return;

      this.canvasSize = nextSize;
      this.inputQueue.writer.enqueueResize(nextSize);
      origin.invalidate();
    });

    if (SUPPORTS_DEVICE_PIXEL_CONTENT_BOX) {
      this.resizeObserver.observe(surface.canvas, { box: "device-pixel-content-box" });
    } else {
      this.resizeObserver.observe(surface.canvas);
      this.observeDevicePixelRatio(surface);
    }

    if (document.activeElement === surface.canvas) {
      this.inputQueue.writer.enqueueFocus(performance.now());
    } else {
      this.inputQueue.writer.enqueueBlur(performance.now());
    }
    this.inputQueue.writer.enqueueVisibility(document.hidden);
  }

  detachSurface(): void {
    if (!this.activeSurface) return;

    // Clear held keys and stop the worker while the canvas is detached.
    this.inputQueue.writer.enqueueBlur(performance.now());
    this.inputQueue.writer.enqueueVisibility(true);
    this.activeSurface = undefined;
    this.releaseSurfaceBindings();
  }

  dispose(): void {
    this.activeSurface = undefined;
    this.canvasSize = undefined;
    this._inputQueue = undefined;
    this.releaseSurfaceBindings();
  }

  /**
   * The page moved the canvas in a way no event here reports, as full screen
   * built out of CSS does: a press held now measures where the canvas stands
   * again for its next move.
   */
  canvasMoved(): void {
    this.pressOrigin?.invalidate();
  }

  private syncSurfaceSize(surface: CanvasCourierDomSurface): void {
    const nextSize = this.measureSurface(surface);
    this.canvasSize = nextSize;
    this.inputQueue.writer.enqueueResize(nextSize);
  }

  private releaseSurfaceBindings(): void {
    this.attachmentAbortController?.abort();
    this.attachmentAbortController = undefined;
    this.resizeObserver?.disconnect();
    this.resizeObserver = undefined;
    this.pressOrigin = undefined;
  }

  /**
   * Call `changed` each time the device pixel ratio changes, as a browser zoom
   * or a move to another screen changes it, until `signal` aborts.
   */
  private watchDevicePixelRatio(changed: () => void, signal: AbortSignal): void {
    if (signal.aborted) return;
    window.matchMedia(`(resolution: ${window.devicePixelRatio}dppx)`).addEventListener(
      "change",
      () => {
        changed();
        this.watchDevicePixelRatio(changed, signal);
      },
      { once: true, signal },
    );
  }

  // Safari doesn't support devicePixelContentBoxSize, so DPR changes don't fire
  // the ResizeObserver. We use a matchMedia query to detect DPR changes instead.
  private observeDevicePixelRatio(surface: CanvasCourierDomSurface): void {
    const mediaQuery = window.matchMedia(`(resolution: ${window.devicePixelRatio}dppx)`);
    mediaQuery.addEventListener(
      "change",
      () => {
        if (this.activeSurface?.canvas !== surface.canvas) {
          return;
        }

        this.syncSurfaceSize(surface);
        this.observeDevicePixelRatio(surface);
      },
      { once: true, signal: this.attachmentAbortController?.signal },
    );
  }
}

/**
 * Where the canvas's padding box stands in the viewport, read once a press
 * and kept while one is held, so a drag places each move by its `clientX`
 * and `clientY` alone.
 *
 * A pointer event's `offsetX` and `offsetY` are worked out from layout, and
 * reading them after the page has changed anything lays the page out again
 * there and then, on every move of a drag. The canvas does not move under a
 * held press unless something moves it, and whatever does (a resize, a
 * scroll, full screen, a new pixel ratio) calls {@link invalidate}: the next
 * event reads the origin again. With no press held there is no move to save
 * and no press to read the origin on, so a hovering mouse keeps `offsetX`,
 * which no layout change can leave stale.
 */
export class PressOrigin {
  private origin: ClientPoint | null = null;
  private isStale = false;
  private readonly pressed = new Set<number>();

  constructor(private readonly measure: () => ClientPoint) {}

  /** A pointer went down on the canvas: the origin is read afresh. */
  press(pointerId: number): void {
    this.pressed.add(pointerId);
    this.origin = this.measure();
    this.isStale = false;
  }

  /** A pointer let go of the canvas. The origin goes with the last one. */
  release(pointerId: number): void {
    this.pressed.delete(pointerId);
    if (this.pressed.size === 0) {
      this.origin = null;
      this.isStale = false;
    }
  }

  /** Something may have moved the canvas: read the origin again before using it. */
  invalidate(): void {
    if (this.origin !== null) this.isStale = true;
  }

  /** The origin to place a pointer event by, or null to read its offset instead. */
  current(): ClientPoint | null {
    if (this.origin !== null && this.isStale) {
      this.origin = this.measure();
      this.isStale = false;
    }
    return this.origin;
  }
}

/**
 * Keys the board answers, so the page must not answer them first.
 *
 * The arrows scroll a page, Space scrolls it further and Backspace used to
 * leave it. Each of those is a key the board is listening for while it has the
 * focus, so the page default is stopped.
 */
export function boardOwnsKey(event: Pick<KeyboardEvent, "key">): boolean {
  switch (event.key) {
    case "ArrowUp":
    case "ArrowDown":
    case "ArrowLeft":
    case "ArrowRight":
    case " ":
    case "Backspace":
      return true;
    default:
      return false;
  }
}

/**
 * Keys that are the page's even while the board has the focus, so the board
 * never hears them.
 *
 * Tab and Shift+Tab walk the focus on to the page's next control and back to
 * its last one, on every board alike. `E` and `Q` cycle the units, and the
 * replay's viewpoint is picked by number or from its list.
 */
export function isPageKey(event: Pick<KeyboardEvent, "key">): boolean {
  return event.key === "Tab";
}
