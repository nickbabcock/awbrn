/** How long the last frames took to update and to show, on the worker's clock. */

/** A spread of one measure over the frames kept, in milliseconds. */
export interface TimingSummary {
  mean: number;
  p50: number;
  p95: number;
  max: number;
}

export interface FrameTimingSummary {
  /** Frames the summary covers: the latest, up to the window. */
  frames: number;
  /** The engine's update, which with Bevy drawing includes its render. */
  update: TimingSummary;
  /** Applying the draw list and drawing it, with Pixi. */
  present: TimingSummary;
  /** From one frame's start to the next's, while frames came in a row. */
  interval: TimingSummary;
}

const EMPTY: TimingSummary = { mean: 0, p50: 0, p95: 0, max: 0 };

/** Frames this far apart (ms) are not counted as one run of frames. */
const GAP = 250;

export class FrameTimings {
  readonly #update: Float64Array;
  readonly #present: Float64Array;
  readonly #interval: Float64Array;
  #count = 0;
  #intervals = 0;
  #lastStart: number | undefined;

  constructor(readonly window = 240) {
    this.#update = new Float64Array(window);
    this.#present = new Float64Array(window);
    this.#interval = new Float64Array(window);
  }

  /** One frame that started at `start` and spent so long in each part. */
  record(start: number, update: number, present: number): void {
    const slot = this.#count % this.window;
    this.#update[slot] = update;
    this.#present[slot] = present;
    this.#count++;
    if (this.#lastStart !== undefined && start - this.#lastStart < GAP) {
      this.#interval[this.#intervals % this.window] = start - this.#lastStart;
      this.#intervals++;
    }
    this.#lastStart = start;
  }

  /** Forgets every frame so far. */
  clear(): void {
    this.#count = 0;
    this.#intervals = 0;
    this.#lastStart = undefined;
  }

  summary(): FrameTimingSummary {
    const frames = Math.min(this.#count, this.window);
    return {
      frames,
      update: summarize(this.#update, frames),
      present: summarize(this.#present, frames),
      interval: summarize(this.#interval, Math.min(this.#intervals, this.window)),
    };
  }
}

function summarize(samples: Float64Array, count: number): TimingSummary {
  if (count === 0) return EMPTY;
  const sorted = samples.slice(0, count).sort();
  let total = 0;
  for (const sample of sorted) total += sample;
  const at = (q: number) => sorted[Math.min(count - 1, Math.floor(q * count))];
  return { mean: total / count, p50: at(0.5), p95: at(0.95), max: sorted[count - 1] };
}
