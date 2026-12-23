/**
 * The worker's frames: read input, advance the engine, show what it drew,
 * then settle the calls that waited for a frame.
 */
import { applyDrawFrame } from "./draw_list/applier.ts";
import type { DrawBackend, DrawMemory } from "./draw_list/applier.ts";
import type { DrawListFrame } from "./draw_list/protocol.ts";
import { FrameTimings } from "./frame_timings.ts";

/** What a frame needs of the engine. */
export interface FrameEngine {
  update(): void;
  drain_draw_list(): DrawListFrame;
  /** Advances each update by `seconds` rather than by the real clock; unset, the clock again. */
  set_frame_time(seconds?: number): void;
}

export interface StepOptions {
  /**
   * The seconds this frame alone advances the game by, whatever the loop's
   * frame time: 0 draws it without moving the game on.
   */
  frameTime?: number;
  /**
   * Runs just before the frame is drawn, in the same task, so whatever it
   * asks of the next frame drawn gets this one, even with other steps and
   * calls drawing frames around it.
   */
  before?: () => void;
}

interface Step extends StepOptions {
  resolve: (frame: number) => void;
  reject: (error: unknown) => void;
}

/** A renderer drawing from the draw list, outside Bevy. */
export interface FramePresenter extends DrawBackend {
  /** Shows what was applied this frame, which started at `now` (ms). */
  render(now: number): void;
}

export interface FrameInput {
  /** Hands the engine everything that arrived since the last frame. */
  drain(): void;
  /** False while the page is hidden. */
  shouldUpdate(): boolean;
}

export interface FrameLoopOptions {
  engine: FrameEngine;
  /** The engine's memory, which a drain's nodes are read from. */
  memory: DrawMemory;
  input: FrameInput;
  /** Draws the draw list; leave it out when Bevy draws the canvas itself. */
  presenter?: FramePresenter;
  /** Told that the engine threw, after which every call to it throws. */
  onCrash?: (error: unknown) => void;
  requestFrame?: (callback: () => void) => unknown;
  /** The clock frame times are read from, in milliseconds. */
  now?: () => number;
}

/** What one frame did. */
export interface FrameInfo {
  /** Whether the drain held anything new: a change, or a node to upsert. */
  changed: boolean;
}

/** Told the count of every frame drawn, from 1, and what it did. */
export type FrameListener = (frame: number, info: FrameInfo) => void;

export class FrameLoop {
  #frames = 0;
  #awaiting: (() => void)[] = [];
  #listeners = new Set<FrameListener>();
  #paused = false;
  #running = false;
  /** Calls waiting for a frame drawn on an animation frame, paused or not. */
  #steps: Step[] = [];
  /** Seconds every update advances by, or null for the real clock. */
  #frameTime: number | null = null;
  readonly #info: FrameInfo = { changed: false };
  readonly #now: () => number;
  /** How long the engine's update and the presenter take, frame by frame. */
  readonly timings = new FrameTimings();
  readonly #engine: FrameEngine;
  readonly #memory: DrawMemory;
  readonly #input: FrameInput;
  readonly #presenter: FramePresenter | undefined;
  readonly #onCrash: ((error: unknown) => void) | undefined;
  readonly #requestFrame: (callback: () => void) => unknown;

  constructor(options: FrameLoopOptions) {
    this.#engine = options.engine;
    this.#memory = options.memory;
    this.#input = options.input;
    this.#presenter = options.presenter;
    this.#onCrash = options.onCrash;
    this.#requestFrame = options.requestFrame ?? ((callback) => requestAnimationFrame(callback));
    this.#now = options.now ?? (() => performance.now());
  }

  /** Frames drawn so far. */
  get frames(): number {
    return this.#frames;
  }

  /** Starts drawing a frame on every animation frame. */
  start(): void {
    if (this.#running) return;
    this.#running = true;
    this.#requestFrame(this.#tick);
  }

  stop(): void {
    this.#running = false;
  }

  /**
   * Advances the engine and shows the result now. Every call that changes
   * the board between animation frames and must be seen at once comes
   * through here, so the draw list is never left behind Bevy's own canvas.
   */
  drawFrame(): void {
    const start = this.#now();
    this.#callEngine(() => this.#engine.update());
    const updated = this.#now();
    const presenter = this.#presenter;
    let changed = true;
    if (presenter) {
      // Applied before anything else calls into the app, which may move the
      // nodes the drain points at.
      changed = applyDrawFrame(this.#engine.drain_draw_list(), this.#memory, presenter);
      presenter.render(start);
    }
    this.timings.record(start, updated - start, presenter ? this.#now() - updated : 0);
    this.#frames++;
    this.#info.changed = changed;
    // The calls waiting on this frame are taken before the listeners run: one
    // a listener makes waits for the next frame, which is the next it sees.
    const shown = this.#awaiting;
    this.#awaiting = [];
    for (const listener of this.#listeners) listener(this.#frames, this.#info);
    for (const resolve of shown) resolve();
  }

  /**
   * A trap leaves the engine borrowed, so every call after it throws too: one
   * that a command's caller was told of is found here on the next frame. A
   * presenter that throws is not the engine, and the next frame is drawn.
   */
  #callEngine(call: () => void): void {
    try {
      call();
    } catch (error) {
      this.#onCrash?.(error);
      throw error;
    }
  }

  /** Settles once the next frame is drawn. */
  nextFrame(): Promise<void> {
    return new Promise((resolve) => this.#awaiting.push(resolve));
  }

  /** Draws a frame now when a call is waiting for one. */
  flushAwaiting(): void {
    if (this.#awaiting.length > 0) this.drawFrame();
  }

  /** Calls `listener` after every frame; the result stops it. */
  onFrame(listener: FrameListener): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  /**
   * Stops advancing on animation frames, with input still read, or starts
   * again. A step draws one frame while paused.
   */
  setPaused(paused: boolean): void {
    this.#paused = paused;
  }

  get paused(): boolean {
    return this.#paused;
  }

  /** Advances every update by `seconds` from now on, or by the real clock when null. */
  setFrameTime(seconds: number | null): void {
    // The engine refuses a frame time it cannot step by; then the loop
    // keeps the one it had.
    this.#engine.set_frame_time(seconds ?? undefined);
    this.#frameTime = seconds;
  }

  get frameTime(): number | null {
    return this.#frameTime;
  }

  /**
   * Draws a frame on the next animation frame, paused or not, and settles
   * with its count. Unlike `drawFrame`, the frame is shown before the next
   * one is drawn, as it would be running. A `frameTime` applies to that frame
   * alone, so steps asked for at once cannot undo each other's. Rejects if
   * the frame could not be drawn, as when the engine refuses its frame time.
   */
  stepOnNextFrame(options: StepOptions = {}): Promise<number> {
    return new Promise((resolve, reject) => this.#steps.push({ ...options, resolve, reject }));
  }

  /**
   * Pauses, every frame moving the game on by `frameTime` seconds, for
   * stepping: the steps' frames, and any other drawn while paused, such as a
   * jump shown at once, so a stepped game moves only by whole
   * frame times. Lasts until `setFrameTime(null)`. Throws, changing nothing,
   * when the engine refuses the frame time.
   */
  pauseAt(frameTime: number): void {
    this.setFrameTime(frameTime);
    this.setPaused(true);
  }

  /**
   * Pauses at `frameTime` seconds a frame (a 60th unless given) and draws
   * `count` frames, one per animation frame, as {@link pauseAt} and
   * {@link stepOnNextFrame} do. `each` runs just before each frame is drawn,
   * as a step's `before`, and what it returns is waited for before the next
   * step is asked for. Lasts until {@link resume}. A step that fails rejects
   * at once: what `each` started for it is left to settle on its own, and
   * its failure, if it fails, is not reported.
   */
  async stepFrames(
    count: number,
    frameTime = 1 / 60,
    each?: () => Promise<unknown> | undefined,
  ): Promise<void> {
    if (!Number.isInteger(count) || count < 0) {
      throw new RangeError(`Cannot step ${count} frames`);
    }
    // Each step carries its frame time too, so another call setting the
    // loop's meanwhile does not change this one's steps.
    this.pauseAt(frameTime);
    for (let i = 0; i < count; i++) {
      let pending: Promise<unknown> | undefined;
      try {
        await this.stepOnNextFrame({ frameTime, before: each && (() => (pending = each())) });
      } catch (error) {
        pending?.catch(() => {});
        throw error;
      }
      await pending;
    }
  }

  /** Runs on animation frames again, on the real clock, after stepping. */
  resume(): void {
    this.setFrameTime(null);
    this.setPaused(false);
  }

  #drawStep(step: Step): void {
    try {
      if (step.frameTime === undefined) {
        step.before?.();
        this.drawFrame();
      } else {
        // Taken first: a frame time the engine refuses leaves nothing of
        // the step behind, not even what `before` asked for.
        this.#engine.set_frame_time(step.frameTime);
        try {
          step.before?.();
          this.drawFrame();
        } finally {
          this.#engine.set_frame_time(this.#frameTime ?? undefined);
        }
      }
    } catch (error) {
      step.reject(error);
      return;
    }
    step.resolve(this.#frames);
  }

  readonly #tick = () => {
    if (!this.#running) return;
    // Asked for first, so a frame that throws cannot stop the frames after it.
    this.#requestFrame(this.#tick);
    this.#callEngine(() => this.#input.drain());
    if (this.#input.shouldUpdate() && (!this.#paused || this.#steps.length > 0)) {
      const step = this.#steps.shift();
      if (step) this.#drawStep(step);
      else this.drawFrame();
    }
  };
}
