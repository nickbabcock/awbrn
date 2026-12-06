/**
 * When to compare the two renderers' frames, and what the comparisons found.
 * Pure: the capture itself is in capture.ts.
 */
import type { FrameDiff } from "./diff.ts";

/**
 * Decides which frames are compared: every frame something asked about, and,
 * with an interval, a frame at most that often once the draw list has changed
 * since the last comparison. A frame nothing changed in looks as the last did,
 * so comparing it again tells nothing new.
 */
export class ParitySchedule {
  #interval = 0;
  #last = -Infinity;
  #changed = true;
  #inFlight = 0;

  /** Frames between comparisons made unasked; 0 compares only when asked. */
  get interval(): number {
    return this.#interval;
  }

  set interval(frames: number) {
    if (!Number.isInteger(frames) || frames < 0) {
      throw new RangeError(`A parity interval of ${frames} frames`);
    }
    this.#interval = frames;
  }

  /**
   * Whether frame `frame`, which `changed` the draw list or not, is compared.
   * `requested` when a call is waiting for a comparison. An unasked one waits
   * while another is still being made, so a slow readback cannot pile up.
   */
  due(frame: number, changed: boolean, requested: boolean): boolean {
    this.#changed ||= changed;
    if (requested) return true;
    return (
      this.#interval > 0 &&
      this.#inFlight === 0 &&
      this.#changed &&
      frame - this.#last >= this.#interval
    );
  }

  /** A comparison of `frame` started. */
  begin(frame: number): void {
    this.#last = frame;
    this.#changed = false;
    this.#inFlight++;
  }

  /**
   * A frame due unasked was not compared, as nobody saw it. The interval
   * counts from it; what changed is still to be compared.
   */
  skip(frame: number): void {
    this.#last = frame;
  }

  /** A comparison finished, or failed. */
  end(): void {
    this.#inFlight = Math.max(0, this.#inFlight - 1);
  }
}

/** How one frame of Bevy's and Pixi's compared. */
export interface ParityReport extends FrameDiff {
  /** The frame's count, as the frame loop numbers them. */
  frame: number;
  /** Both canvases' size in device pixels. */
  width: number;
  height: number;
  /** The channel difference a pixel may have and still match. */
  tolerance: number;
  /** Milliseconds from the frame to the finished comparison. */
  elapsed: number;
}

/**
 * The images a comparison kept. They are owned by whoever is given them, who
 * closes them or sends them on.
 */
export interface ParityImageSet {
  /** Each differing pixel, yellow (slight) to red, over transparency. */
  heatmap?: ImageBitmap;
  /** What each renderer drew. */
  bevy?: ImageBitmap;
  pixi?: ImageBitmap;
}

/** One comparison asked for: how the frames compared, and the images asked of it. */
export interface ParityCapture {
  report: ParityReport;
  images?: ParityImageSet;
}

/** The images `capture` holds, to close or to send rather than copy. */
export function captureImages({ images }: ParityCapture): ImageBitmap[] {
  return images ? Object.values(images).filter((image) => image !== undefined) : [];
}

/** Every comparison made so far, in brief. */
export interface ParityStats {
  /** Frames compared. */
  checked: number;
  /**
   * Frames due unasked that were not compared, as the page hid them: drawn
   * while a board loaded, before it had a view of its own.
   */
  skipped: number;
  /** Frames with any pixel over the tolerance. */
  over: number;
  /** The largest channel difference of any frame. */
  maxDelta: number;
  /** The frame with the most differing pixels, when any differed. */
  worst: { frame: number; differing: number; maxDelta: number } | null;
}

export function emptyParityStats(): ParityStats {
  return { checked: 0, skipped: 0, over: 0, maxDelta: 0, worst: null };
}

/** A report shaped from a frame's diff, without images. */
export function parityReport(
  frame: number,
  width: number,
  height: number,
  tolerance: number,
  diff: FrameDiff,
  elapsed: number,
): ParityReport {
  return {
    frame,
    width,
    height,
    tolerance,
    differing: diff.differing,
    maxDelta: diff.maxDelta,
    meanDelta: diff.meanDelta,
    bounds: diff.bounds && { ...diff.bounds },
    elapsed,
  };
}

/** A copy of `report`, which its owner may change freely. */
export function copyReport(report: ParityReport): ParityReport {
  return { ...report, bounds: report.bounds && { ...report.bounds } };
}

/** `stats` with `report` counted. */
export function countReport(stats: ParityStats, report: ParityReport): ParityStats {
  const over = report.differing > 0;
  const worse = over && (stats.worst === null || report.differing > stats.worst.differing);
  return {
    ...stats,
    checked: stats.checked + 1,
    over: stats.over + (over ? 1 : 0),
    maxDelta: Math.max(stats.maxDelta, report.maxDelta),
    worst: worse
      ? { frame: report.frame, differing: report.differing, maxDelta: report.maxDelta }
      : stats.worst,
  };
}
