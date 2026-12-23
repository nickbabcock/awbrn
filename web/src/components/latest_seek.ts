export interface LatestSeekOptions<T> {
  /** When a waiting target is where the board already went. */
  isSame?: (a: T, b: T) => boolean;
  /**
   * How many seeks may be out at once, as long as each of them `overlaps`.
   * Answers come back in the order they were asked, so a longer window shows
   * more of a drag when the wait is the trip rather than the work.
   */
  window?: number;
  overlaps?: (target: T) => boolean;
  /**
   * One target that stands for a waiting one and the one that follows it,
   * or null for the newer to replace the older. A step is relative to where
   * the board is, so a second step pressed while the first waits is taken
   * with it rather than in place of it.
   */
  merge?: (waiting: T, next: T) => T | null;
  /** A target that goes at once, in place of every seek out and the one waiting. */
  supersedes?: (target: T) => boolean;
  /**
   * The least time between two seeks sent, in milliseconds. One asked for sooner
   * waits it out, and counts as in flight meanwhile. A target that `supersedes`
   * never waits.
   */
  minGapMs?: number;
}

/**
 * Seeks paced by their answers: one in flight, or a few that overlap, and
 * only the newest target waiting behind them, unless it can be merged with
 * the one already waiting.
 *
 * A dragged scrubber asks for a new moment on every move, faster than the
 * board can show them. Sending each one would queue a backlog the board works
 * through long after the thumb has stopped, so a newer target replaces the
 * one waiting, and the board stays one answer behind the thumb.
 *
 * Each seek sent is given a number, which `send` is handed to put on the
 * question. An answer that says it back is settled as that seek's, and an
 * answer to a seek no longer out, as one that was reset, is known for what it
 * is (`target`). An answer with no number settles the oldest seek out.
 */
export class LatestSeek<T> {
  private readonly flight: { id: number; target: T }[] = [];
  /** The number the last seek sent was given; never handed out twice. */
  private lastId = 0;
  private waiting: { target: T } | null = null;
  private sent: { target: T } | null = null;
  private readonly isSame: (a: T, b: T) => boolean;
  private readonly window: number;
  private readonly overlaps: (target: T) => boolean;
  private readonly merge: (waiting: T, next: T) => T | null;
  private readonly supersedes: (target: T) => boolean;
  private readonly minGapMs: number;
  private lastSentAt = Number.NEGATIVE_INFINITY;
  /** Set while the target waiting waits out the gap. */
  private gapTimer: ReturnType<typeof setTimeout> | null = null;
  /** What `onInFlight` last heard. */
  private isBusy = false;

  /**
   * `send` reports whether the seek got out, and so whether an answer is
   * coming. `onInFlight` hears each time that changes.
   */
  constructor(
    private readonly send: (target: T, id: number) => boolean,
    private readonly onInFlight: (inFlight: boolean) => void = () => {},
    {
      isSame = Object.is,
      window = 1,
      overlaps = () => false,
      merge = () => null,
      supersedes = () => false,
      minGapMs = 0,
    }: LatestSeekOptions<T> = {},
  ) {
    this.isSame = isSame;
    this.window = window;
    this.overlaps = overlaps;
    this.merge = merge;
    this.supersedes = supersedes;
    this.minGapMs = minGapMs;
  }

  /** The oldest seek that is out, whose answer comes back next. */
  get flying(): { target: T } | null {
    return this.flight.length > 0 ? { target: this.flight[0]!.target } : null;
  }

  /** The seek numbered `id`, while it is out; undefined once it is not. */
  target(id: number): T | undefined {
    return this.flight.find((out) => out.id === id)?.target;
  }

  /**
   * Where the board is going: the target waiting, else the newest one out,
   * else null once every answer is in. A relative move counts from here.
   */
  get newest(): { target: T } | null {
    if (this.waiting) return this.waiting;
    return this.flight.length > 0 ? { target: this.flight[this.flight.length - 1]!.target } : null;
  }

  request(target: T): void {
    if (this.supersedes(target)) {
      // The seeks out are let go, still counted as in flight: this one takes
      // their place before anyone hears the flight end.
      this.flight.length = 0;
      this.waiting = null;
      this.sent = null;
      this.cancelGap();
      this.lastId += 1;
      const id = this.lastId;
      if (this.send(target, id)) {
        this.flight.push({ id, target });
        this.sent = { target };
        this.lastSentAt = Date.now();
      }
      this.report();
      return;
    }
    const next = (this.waiting && this.merge(this.waiting.target, target)) ?? target;
    if (!this.canSend(next)) {
      this.waiting = { target: next };
      return;
    }
    const wait = this.lastSentAt + this.minGapMs - Date.now();
    if (wait > 0) {
      this.waiting = { target: next };
      this.gapTimer ??= setTimeout(() => {
        this.gapTimer = null;
        this.sendWaiting();
        this.report();
      }, wait);
      this.report();
      return;
    }
    // On a busy page the gap can pass before its timer runs, which would then
    // send an older target after this one.
    this.waiting = null;
    this.cancelGap();
    this.lastId += 1;
    const id = this.lastId;
    if (this.send(next, id)) {
      this.flight.push({ id, target: next });
      this.sent = { target: next };
      this.lastSentAt = Date.now();
    }
    this.report();
  }

  /**
   * A seek out was answered: the one numbered `id`, else the oldest. Answers
   * come back in the order they were asked, so a seek asked before it that
   * is still out was lost, and goes with it. Then the target waiting is
   * sent, unless it is where the board went.
   */
  settle(id?: number): void {
    const at = id === undefined ? 0 : this.flight.findIndex((out) => out.id === id);
    if (at < 0) return;
    this.flight.splice(0, at + 1);
    this.report();
    if (this.gapTimer === null) this.sendWaiting();
  }

  private sendWaiting(): void {
    const waiting = this.waiting;
    if (waiting === null || !this.canSend(waiting.target)) return;
    this.waiting = null;
    if (this.sent === null || !this.isSame(waiting.target, this.sent.target)) {
      this.request(waiting.target);
    }
  }

  /**
   * A seek out was refused, the one numbered `id`, else the oldest: count
   * that as its answer, and forget what was waiting.
   */
  fail(id?: number): void {
    if (id !== undefined && this.target(id) === undefined) return;
    this.waiting = null;
    this.settle(id);
  }

  /**
   * Drop everything: for answers that are never coming back, or that are no
   * longer wanted. The numbers of the seeks dropped are not handed out again,
   * so an answer to one is never taken for a later seek's.
   */
  reset(): void {
    this.flight.length = 0;
    this.waiting = null;
    this.sent = null;
    this.cancelGap();
    this.report();
  }

  private cancelGap(): void {
    if (this.gapTimer !== null) clearTimeout(this.gapTimer);
    this.gapTimer = null;
  }

  private report(): void {
    const isBusy = this.flight.length > 0 || this.gapTimer !== null;
    if (isBusy === this.isBusy) return;
    this.isBusy = isBusy;
    this.onInFlight(isBusy);
  }

  private canSend(target: T): boolean {
    return (
      this.flight.length === 0 ||
      (this.flight.length < this.window &&
        this.overlaps(target) &&
        this.flight.every((out) => this.overlaps(out.target)))
    );
  }
}
