/**
 * Compares the frames Bevy and Pixi drew of the same scene, in the worker
 * that drew them.
 */
import { diffFrames } from "./diff.ts";
import {
  ParitySchedule,
  copyReport,
  countReport,
  emptyParityStats,
  parityReport,
} from "./schedule.ts";
import type { ParityCapture, ParityImageSet, ParityReport, ParityStats } from "./schedule.ts";

/** Which images a comparison keeps: always, only for a frame over the tolerance, or none. */
export type ParityImages = boolean | "over";

export interface ParityCaptureOptions {
  /** The heatmap of the differing pixels. */
  heatmap?: ParityImages;
  /** Each renderer's frame. */
  frames?: ParityImages;
  /** The channel difference allowed; the monitor's own by default. */
  tolerance?: number;
}

/** Both canvases as they stood at one frame. */
export interface FrameSnapshot {
  bevy: ImageBitmap;
  pixi: ImageBitmap;
}

/** What the monitor reads the canvases and makes images with. */
export interface ParitySource {
  /**
   * Starts copying both canvases. The copies are of the canvases as they are
   * when this is called, so it is called in the task that drew them.
   */
  snapshot(): Promise<FrameSnapshot>;
  /** A frame's RGBA8 pixels. */
  pixels(bitmap: ImageBitmap): Uint8ClampedArray;
  /** An image of RGBA8 pixels. */
  image(rgba: Uint8ClampedArray, width: number, height: number): Promise<ImageBitmap>;
}

/**
 * A renderer has not drawn its first frame, so its canvas has nothing to
 * copy. Bevy's renderer starts after the page's first frames: until it has
 * presented once, its WebGPU canvas cannot be read ("The ImageBitmap could
 * not be allocated"), though it has its size. Or it can be read, but holds
 * nothing: see {@link isBlank}.
 */
export class ParityNotDrawn extends Error {
  constructor(options?: ErrorOptions) {
    super("A renderer has not drawn a frame yet", options);
    this.name = "ParityNotDrawn";
  }
}

/**
 * The board was not shown before a call asking to compare it gave up: it was
 * put away, or still loading, and the page keeps its canvas hidden until the
 * engine first reports its view.
 */
export class ParityNotShown extends Error {
  constructor() {
    super("The board was not shown in time to compare it");
    this.name = "ParityNotShown";
  }
}

/**
 * How many frames a renderer may take to draw its first, while the calls
 * waiting on a comparison wait for it rather than fail, and how long after
 * it was made each call waits. The time bounds a paused or hand-stepped loop,
 * which draws no frames to count.
 */
export const NOT_DRAWN_FRAMES = 600;
export const NOT_DRAWN_MS = 10_000;

interface Waiting {
  options: ParityCaptureOptions;
  /** When the call is refused if no renderer has drawn by then (`now`'s clock). */
  deadline: number;
  /**
   * Whether the call has waited on a hidden board: it is then refused at its
   * deadline unless a frame of the board, shown again, answers it first.
   */
  waitedHidden: boolean;
  resolve: (capture: ParityCapture) => void;
  reject: (error: unknown) => void;
}

/**
 * Compares the frames the schedule picks, and the next frame drawn for each
 * call to `capture`. Tell it of every frame with `onFrame`.
 */
export class ParityMonitor {
  readonly schedule = new ParitySchedule();
  #tolerance = 2;
  #waiting: Waiting[] = [];
  #latest: ParityReport | null = null;
  #stats = emptyParityStats();
  #warned = false;
  /** Whether a comparison has been made, which both renderers drawing allows. */
  #hasCompared = false;
  /** The first frame found not yet drawn by a renderer, before any comparison. */
  #notDrawnSince: number | null = null;
  /**
   * Refuses each call still waiting at its deadline, while a renderer has not
   * drawn; set only while such calls wait.
   */
  #notDrawnTimer: ReturnType<typeof setTimeout> | null = null;
  /** Why the calls waiting have waited: the last not-drawn failure. */
  #notDrawn: ParityNotDrawn | null = null;
  /**
   * Whether the board is shown: from its first reported view until it is put
   * away or another loads. The page hides the canvas outside that, and what
   * is drawn there (a board loading, at no view of its own yet) is no frame
   * anybody sees.
   */
  #shown = false;

  constructor(
    private readonly source: ParitySource,
    private readonly now: () => number = () => performance.now(),
  ) {}

  /** The channel difference a pixel may have and still match. */
  get tolerance(): number {
    return this.#tolerance;
  }

  set tolerance(tolerance: number) {
    if (!(tolerance >= 0 && tolerance <= 255)) {
      throw new RangeError(`A parity tolerance of ${tolerance}`);
    }
    this.#tolerance = tolerance;
  }

  /** The last comparison. */
  get latest(): ParityReport | null {
    return this.#latest && copyReport(this.#latest);
  }

  get stats(): ParityStats {
    return { ...this.#stats, worst: this.#stats.worst && { ...this.#stats.worst } };
  }

  /** Forgets the comparisons counted so far. */
  resetStats(): void {
    this.#stats = emptyParityStats();
  }

  /** The board is shown: the engine has reported its view. */
  show(): void {
    this.#shown = true;
    this.#armNotDrawn();
  }

  /**
   * The board is put away, or another is loading: until the next is shown,
   * comparisons made unasked are skipped and counted as such, and calls wait.
   */
  hide(): void {
    this.#shown = false;
    for (const call of this.#waiting) call.waitedHidden = true;
    this.#armNotDrawn();
  }

  /**
   * Compares the next frame drawn, or while the board is hidden, the first
   * frame drawn once it is shown; refused if that is not within
   * {@link NOT_DRAWN_MS}.
   */
  capture(options: ParityCaptureOptions = {}): Promise<ParityCapture> {
    const called = new Promise<ParityCapture>((resolve, reject) =>
      this.#waiting.push({
        options,
        resolve,
        reject,
        deadline: this.now() + NOT_DRAWN_MS,
        waitedHidden: !this.#shown,
      }),
    );
    if (!this.#shown) this.#armNotDrawn();
    return called;
  }

  /** Frame `frame` was just drawn; `changed` says whether its draw list held anything new. */
  onFrame(frame: number, changed: boolean): void {
    if (!this.#shown) {
      // A frame nobody sees is not compared: one the interval would have
      // compared is counted as skipped, and the calls wait for the board.
      if (this.schedule.due(frame, changed, false)) {
        this.schedule.skip(frame);
        this.#stats = { ...this.#stats, skipped: this.#stats.skipped + 1 };
      }
      return;
    }
    const waiting = this.#waiting;
    if (!this.schedule.due(frame, changed, waiting.length > 0)) return;
    this.#waiting = [];
    this.schedule.begin(frame);
    const started = this.now();
    let snapshot: Promise<FrameSnapshot>;
    try {
      snapshot = this.source.snapshot();
    } catch (error) {
      snapshot = Promise.reject(error);
    }
    void this.#compare(frame, started, snapshot, waiting).finally(() => this.schedule.end());
  }

  async #compare(
    frame: number,
    started: number,
    snapshot: Promise<FrameSnapshot>,
    waiting: Waiting[],
  ): Promise<void> {
    // The monitor's tolerance as the frame was drawn, even if it changes
    // while the frame is read.
    const tolerance = this.#tolerance;
    const tolerances = new Set(waiting.map(({ options }) => options.tolerance ?? tolerance));
    tolerances.add(tolerance);
    let frames: FrameSnapshot | undefined;
    // Whether a caller was given the frames, which are then theirs to close.
    let kept = false;
    try {
      frames = await snapshot;
      const { bevy, pixi } = frames;
      if (bevy.width !== pixi.width || bevy.height !== pixi.height) {
        throw new Error(
          `Bevy's canvas is ${bevy.width}×${bevy.height} and Pixi's ${pixi.width}×${pixi.height}`,
        );
      }
      const { width, height } = bevy;
      const a = this.source.pixels(bevy);
      const b = this.source.pixels(pixi);
      // Until both have drawn once, a blank canvas is one still to be drawn,
      // not a frame to compare. Once they have, it is a frame like any other.
      if (!this.#hasCompared && (isBlank(a) || isBlank(b))) throw new ParityNotDrawn();
      const reports = new Map<number, ParityReport>();
      for (const each of tolerances) {
        const diff = diffFrames(a, b, width, height, { tolerance: each });
        reports.set(each, parityReport(frame, width, height, each, diff, 0));
      }
      const elapsed = this.now() - started;
      for (const report of reports.values()) report.elapsed = elapsed;
      const own = reports.get(tolerance)!;
      this.#hasCompared = true;
      this.#notDrawn = null;
      this.#armNotDrawn();
      this.#latest = own;
      this.#stats = countReport(this.#stats, own);

      for (const { options, resolve } of waiting) {
        const report = reports.get(options.tolerance ?? tolerance)!;
        const over = report.differing > 0;
        const wants = (images: ParityImages | undefined) =>
          images === true || (images === "over" && over);
        const images: ParityImageSet = {};
        if (wants(options.heatmap)) {
          const heat = new Uint8ClampedArray(width * height * 4);
          diffFrames(a, b, width, height, { tolerance: report.tolerance, heatmap: heat });
          images.heatmap = await this.source.image(heat, width, height);
        }
        // The first caller asking for the frames is given them, and each
        // other a copy of its own: whoever has them may close them or send
        // them on.
        if (wants(options.frames) && !kept) {
          images.bevy = bevy;
          images.pixi = pixi;
          kept = true;
        } else if (wants(options.frames)) {
          images.bevy = await this.source.image(a, width, height);
          images.pixi = await this.source.image(b, width, height);
        }
        const result: ParityCapture = { report: copyReport(report) };
        if (images.heatmap || images.bevy) result.images = images;
        resolve(result);
      }
      if (!kept) {
        bevy.close();
        pixi.close();
      }
    } catch (error) {
      if (!kept) {
        frames?.bevy.close();
        frames?.pixi.close();
      }
      // A renderer still starting is not a failure: the calls waiting go on
      // to a later frame, and nothing is said, for a while.
      if (error instanceof ParityNotDrawn && !this.#hasCompared) {
        this.#notDrawnSince ??= frame;
        if (frame - this.#notDrawnSince < NOT_DRAWN_FRAMES) {
          this.#waiting.unshift(...waiting);
          this.#notDrawn = error;
          this.#armNotDrawn();
          return;
        }
      }
      // Once both renderers have drawn, a canvas that cannot be copied is
      // not one still starting.
      const failure =
        error instanceof ParityNotDrawn && this.#hasCompared
          ? new Error("A renderer's frame could not be copied", { cause: error.cause })
          : error;
      if (waiting.length === 0 && !this.#warned) {
        this.#warned = true;
        console.warn("Comparing Bevy's frame with Pixi's failed:", failure);
      }
      for (const { reject } of waiting) reject(failure);
    }
  }

  /**
   * Why `call` is waiting rather than compared, if its deadline holds: a board
   * hidden, or shown again with no frame drawn since, before a renderer that
   * has not drawn.
   */
  #waitingWhy(call: Waiting): Error | null {
    if (!this.#shown) return new ParityNotShown();
    return this.#notDrawn ?? (call.waitedHidden ? new ParityNotShown() : null);
  }

  /**
   * Sets the timer for the first deadline among the calls waiting on a
   * renderer that has not drawn, or on a board not shown, or clears it when
   * none are.
   */
  #armNotDrawn(): void {
    if (this.#notDrawnTimer !== null) clearTimeout(this.#notDrawnTimer);
    this.#notDrawnTimer = null;
    const bounded = this.#waiting.filter((call) => this.#waitingWhy(call) !== null);
    if (bounded.length === 0) return;
    const first = Math.min(...bounded.map(({ deadline }) => deadline));
    this.#notDrawnTimer = setTimeout(
      () => {
        this.#notDrawnTimer = null;
        const at = this.now();
        const still: Waiting[] = [];
        const late: [Waiting, Error][] = [];
        for (const call of this.#waiting) {
          const error = call.deadline <= at ? this.#waitingWhy(call) : null;
          if (error === null) still.push(call);
          else late.push([call, error]);
        }
        this.#waiting = still;
        for (const [{ reject }, error] of late) reject(error);
        this.#armNotDrawn();
      },
      Math.max(0, first - this.now()),
    );
  }
}

/**
 * Whether `rgba` holds no color at all: a canvas copied before its renderer
 * first presented to it. Bevy's WebGPU canvas, once configured, can sometimes
 * be copied before its first frame, and reads black. Neither renderer draws
 * black where nothing is, as both clear to the board's own color first.
 */
export function isBlank(rgba: Uint8ClampedArray): boolean {
  for (let i = 0; i < rgba.length; i += 4) {
    if (rgba[i] !== 0 || rgba[i + 1] !== 0 || rgba[i + 2] !== 0) return false;
  }
  return true;
}

/**
 * Reads `bevy` and `pixi`, the canvases the two renderers draw to, through
 * a 2D canvas of the worker's own.
 */
export function canvasParitySource(bevy: OffscreenCanvas, pixi: OffscreenCanvas): ParitySource {
  let scratch: OffscreenCanvasRenderingContext2D | null = null;
  return {
    snapshot: () => {
      // Both copies begin in this task, before the canvases are shown.
      const a = createImageBitmap(bevy);
      const b = createImageBitmap(pixi);
      return Promise.allSettled([a, b]).then(([bevy, pixi]) => {
        if (bevy.status === "fulfilled" && pixi.status === "fulfilled") {
          return { bevy: bevy.value, pixi: pixi.value };
        }
        // One copy failed: the other is closed rather than left to the collector.
        for (const copy of [bevy, pixi]) if (copy.status === "fulfilled") copy.value.close();
        const reason: unknown =
          bevy.status === "rejected" ? bevy.reason : (pixi as PromiseRejectedResult).reason;
        // A canvas with a size that cannot be copied has not been drawn to.
        throw reason instanceof DOMException && reason.name === "InvalidStateError"
          ? new ParityNotDrawn({ cause: reason })
          : reason;
      });
    },
    pixels: (bitmap) => {
      const { width, height } = bitmap;
      if (!scratch || scratch.canvas.width !== width || scratch.canvas.height !== height) {
        scratch = new OffscreenCanvas(width, height).getContext("2d", {
          willReadFrequently: true,
        });
        if (!scratch) throw new Error("The worker has no 2D canvas to read frames with");
      }
      scratch.clearRect(0, 0, width, height);
      scratch.drawImage(bitmap, 0, 0);
      return scratch.getImageData(0, 0, width, height).data;
    },
    image: (rgba, width, height) =>
      createImageBitmap(new ImageData(rgba as Uint8ClampedArray<ArrayBuffer>, width, height)),
  };
}
