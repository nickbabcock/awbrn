/**
 * Comparing Bevy's frames with Pixi's in the worker that draws both: the
 * monitor, told of every frame and of the board being shown, and the control
 * the page reaches it through. The worker loads this only for a game that
 * compares, so a game drawn with one renderer carries none of it.
 */
import { proxy, transfer } from "comlink";
import type { ProxyMarked } from "comlink";
import type { FrameLoop } from "../frame_loop.ts";
import { ParityMonitor } from "./capture.ts";
import type { ParityCaptureOptions, ParitySource } from "./capture.ts";
import { captureImages } from "./schedule.ts";
import type { ParityCapture, ParityReport, ParityStats } from "./schedule.ts";

/** Reads the canvases the worker draws to, for {@link compareFrames}. */
export { canvasParitySource } from "./capture.ts";

/** The last comparison, the count so far, and when the next is made unasked. */
export interface ParityStatus {
  latest: ParityReport | null;
  stats: ParityStats;
  interval: number;
  tolerance: number;
}

export interface ParityCaptureRequest extends ParityCaptureOptions {
  /**
   * Whether a paused game draws a frame of its own for the comparison, one
   * that does not move it on (the default), or the comparison waits for the
   * next frame stepped.
   */
  drawWhenPaused?: boolean;
}

/**
 * The comparisons of a game that draws with both renderers. The images of a
 * capture are the caller's, sent rather than copied.
 */
export interface ParityControl {
  status(): Promise<ParityStatus>;
  /** Compares the next frame drawn. */
  capture(options?: ParityCaptureRequest): Promise<ParityCapture>;
  /**
   * Pauses and draws `count` frames, one per animation frame, as stepping
   * does, comparing each.
   */
  stepAndCapture(
    count: number,
    options?: ParityCaptureOptions & { frameTime?: number },
  ): Promise<ParityCapture[]>;
  /**
   * Compares a frame unasked at most every `frames` frames, once the draw
   * list has changed; 0 stops it. `tolerance` sets the channel difference a
   * pixel may have and still match.
   */
  setInterval(frames: number, tolerance?: number): Promise<void>;
  /** Forgets the comparisons counted so far. */
  resetStats(): Promise<void>;
}

/**
 * A comparison at most every this many frames, and only after the draw list
 * changed, until the page asks for another interval.
 */
const PARITY_INTERVAL = 30;

/** The comparisons of a game, as the worker drives them. */
export interface FrameComparison {
  /** The board is shown: the engine has reported its view. */
  show(): void;
  /** The board is put away, or another starts loading. */
  hide(): void;
  /** Compares the frames `loop` draws, and gives the control of it. */
  attach(loop: FrameLoop): ParityControl & ProxyMarked;
}

/** Closes the images of a comparison no one takes. */
function closeCapture(capture: ParityCapture): void {
  for (const image of captureImages(capture)) image.close();
}

/** Compares the frames `source` reads, as the two renderers draw them. */
export function compareFrames(source: ParitySource): FrameComparison {
  const monitor = new ParityMonitor(source);
  monitor.schedule.interval = PARITY_INTERVAL;
  return {
    show: () => monitor.show(),
    hide: () => monitor.hide(),
    attach(loop) {
      loop.onFrame((frame, { changed }) => monitor.onFrame(frame, changed));
      return proxy<ParityControl>({
        status: async () => ({
          latest: monitor.latest,
          stats: monitor.stats,
          interval: monitor.schedule.interval,
          tolerance: monitor.tolerance,
        }),
        capture: async ({ drawWhenPaused = true, ...options } = {}) => {
          let capture!: Promise<ParityCapture>;
          if (loop.paused && drawWhenPaused) {
            // A frame of its own for the comparison, which does not move a
            // paused game on.
            try {
              await loop.stepOnNextFrame({
                frameTime: 0,
                before: () => (capture = monitor.capture(options)),
              });
            } catch (error) {
              // A step that failed after asking leaves its comparison to a
              // later frame, after this call has given up: no one takes its
              // images, and its failure is no one's to report.
              if (capture) capture.then(closeCapture, () => {});
              throw error;
            }
          } else {
            capture = monitor.capture(options);
          }
          const done = await capture;
          return transfer(done, captureImages(done));
        },
        stepAndCapture: async (count, { frameTime, ...options } = {}) => {
          const captures: ParityCapture[] = [];
          let failed = false;
          try {
            // Asked for as each step draws, so the comparison is of that
            // step's frame whatever else draws one meanwhile.
            await loop.stepFrames(count, frameTime, () =>
              monitor.capture(options).then((capture) => {
                // A step that failed leaves its comparison to a later frame,
                // after this call has given up: no one takes its images.
                if (failed) closeCapture(capture);
                else captures.push(capture);
              }),
            );
          } catch (error) {
            // The images of the steps compared so far go nowhere: closed here.
            failed = true;
            captures.forEach(closeCapture);
            throw error;
          }
          return transfer(captures, captures.flatMap(captureImages));
        },
        setInterval: async (frames, tolerance) => {
          monitor.schedule.interval = frames;
          if (tolerance !== undefined) monitor.tolerance = tolerance;
        },
        resetStats: async () => monitor.resetStats(),
      });
    },
  };
}
