import { CanvasCourierTransport } from "./dom_transport";
import type { CanvasCourierCompanion, CanvasCourierSurface } from "./types";

export interface CanvasCourierHostOptions {
  /**
   * Asked each time a canvas is made: a layout for a second canvas beside it,
   * or nothing for the canvas alone.
   */
  companion?: () => CanvasCourierCompanion | undefined;
}

/** What a screen reader calls the board. */
export const BOARD_LABEL = "Game board";

/** What a screen reader adds after the board's name: where its keys are. */
export const BOARD_HINT = "Press ? for its keys.";

/** Keep one canvas when its component changes. */
export class CanvasCourierHost {
  private element: HTMLCanvasElement | null = null;
  private companionCanvas: HTMLCanvasElement | null = null;
  private layout: CanvasCourierCompanion | undefined;
  /** What sits in the container: the canvas, or the frame holding both. */
  private root: HTMLElement | null = null;
  private container: HTMLElement | null = null;
  private transport = new CanvasCourierTransport();
  private cursor = "";
  private description = BOARD_HINT;

  constructor(
    private className: string,
    private readonly onSurface: (
      surface: CanvasCourierSurface,
      transport: CanvasCourierTransport,
    ) => void,
    private readonly options: CanvasCourierHostOptions = {},
  ) {}

  get canvas(): HTMLCanvasElement | null {
    return this.element;
  }

  setClassName(className: string): void {
    this.className = className;
    if (this.element !== null) {
      this.element.className = className;
    }
    if (this.companionCanvas !== null) {
      this.companionCanvas.className = className;
    }
  }

  setCursor(cursor: string): void {
    this.cursor = cursor;
    if (this.element !== null) {
      this.element.style.cursor = cursor;
    }
  }

  /** What a screen reader adds after the board's name, kept for later canvases too. */
  setDescription(description: string): void {
    this.description = description;
    this.element?.setAttribute("aria-description", description);
  }

  /** The page moved the canvas in a way its events do not report. */
  canvasMoved(): void {
    this.transport.canvasMoved();
  }

  attach(container: HTMLElement): void {
    this.container = container;
    if (this.element === null) {
      this.createSurface(container);
      return;
    }

    container.appendChild(this.root!);
    this.transport.attachSurface({ canvas: this.element });
  }

  detach(container: HTMLElement): void {
    if (this.container !== container) {
      return;
    }

    this.container = null;
    this.transport.detachSurface();
    this.root?.remove();
  }

  /** Stop drawing and hearing input where the canvas stands, until {@link wake}. */
  rest(): void {
    this.transport.detachSurface();
  }

  wake(): void {
    if (this.element !== null && this.container !== null) {
      this.transport.attachSurface({ canvas: this.element });
    }
  }

  /** Replace the canvas and its input queue for a new worker. */
  renew(): void {
    const previous = this.root;
    const previousCanvas = this.element;
    this.releaseLayout();
    this.element = null;
    this.root = null;
    this.transport.dispose();
    this.transport = new CanvasCourierTransport();

    const container = this.container;
    if (container !== null) {
      this.createSurface(container, previous, previousCanvas);
    } else {
      previous?.remove();
    }
  }

  dispose(): void {
    this.transport.dispose();
    this.root?.remove();
    this.releaseLayout();
    this.element = null;
    this.root = null;
    this.container = null;
  }

  private releaseLayout(): void {
    this.layout?.dispose?.();
    this.layout = undefined;
    this.companionCanvas = null;
  }

  private createSurface(
    container: HTMLElement,
    replaces: HTMLElement | null = null,
    replacedCanvas: HTMLCanvasElement | null = null,
  ): void {
    const canvas = document.createElement("canvas");
    canvas.className = this.className;
    canvas.tabIndex = 0;
    // The board is played with keys a screen reader would otherwise take for
    // its own, so it is an application. Its name is short; where its keys are
    // is said after it, as a description.
    canvas.setAttribute("role", "application");
    canvas.setAttribute("aria-label", BOARD_LABEL);
    canvas.setAttribute("aria-description", this.description);
    canvas.style.cursor = this.cursor;

    let root: HTMLElement = canvas;
    let companion: CanvasCourierSurface["companion"];
    const layout = this.options.companion?.();
    if (layout) {
      const second = document.createElement("canvas");
      second.className = this.className;
      // The same board drawn again, for comparing renderers.
      second.setAttribute("aria-hidden", "true");
      root = layout.frame(canvas, second);
      this.layout = layout;
      this.companionCanvas = second;
      companion = { canvas: second, offscreen: second.transferControlToOffscreen() };
    }

    // Keep keyboard focus when the canvas is replaced.
    const hadFocus = replacedCanvas !== null && replacedCanvas === document.activeElement;
    if (replaces !== null && replaces.parentElement === container) {
      replaces.replaceWith(root);
    } else {
      replaces?.remove();
      container.appendChild(root);
    }
    if (hadFocus) {
      canvas.focus({ preventScroll: true });
    }

    this.element = canvas;
    this.root = root;
    const offscreen = canvas.transferControlToOffscreen();
    this.transport.attachSurface({ canvas });
    this.onSurface(
      companion ? { canvas, offscreen, companion } : { canvas, offscreen },
      this.transport,
    );
  }
}
