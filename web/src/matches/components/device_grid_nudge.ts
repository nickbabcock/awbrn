/** A move of the board box, in CSS pixels. */
export interface Nudge {
  x: number;
  y: number;
}

/** How far off a device pixel, in device pixels, the box's corner counts as on it. */
const GRID_SLACK = 1 / 64;

/**
 * The move that puts the box's corner on the device pixel grid, or null to
 * keep the move already made.
 *
 * `at` is where the corner reads now, page CSS pixels, `made` included. A
 * position is read in single precision, which far down a long page is off by
 * more than a sliver of a pixel, so within `GRID_SLACK` it is on the grid. A
 * corner on the grid keeps its move: a layout position halfway between two
 * device pixels would otherwise round one way, then the other, on each read.
 * The move is never more than half a device pixel from where layout put it.
 */
export function nextNudge(
  at: { left: number; top: number },
  made: Nudge,
  ratio: number,
): Nudge | null {
  const slack = GRID_SLACK / ratio;
  const offGrid = (value: number) => Math.round(value * ratio) / ratio - value;
  if (Math.abs(offGrid(at.left)) <= slack && Math.abs(offGrid(at.top)) <= slack) return null;
  const settle = (value: number, move: number) => {
    const next = move + offGrid(value);
    return Math.abs(next) > 0.5 / ratio + slack ? offGrid(value - move) : next;
  };
  const next = { x: settle(at.left, made.x), y: settle(at.top, made.y) };
  if (Math.abs(next.x - made.x) <= slack && Math.abs(next.y - made.y) <= slack) return null;
  return next;
}

/** The most moves the box makes onto the grid in one frame. */
const MOVES_PER_FRAME = 4;

/**
 * The moves left this frame, so the box settles in a few passes however the
 * reads come back. A move the budget refused is owed: `refill` says so, and
 * the box is read again then, so it never stays off the grid waiting for
 * something else to draw it.
 */
export class MoveBudget {
  private spent = 0;
  private owed = false;

  /** Spends a move; false when none is left this frame. */
  take(): boolean {
    if (this.spent >= MOVES_PER_FRAME) {
      this.owed = true;
      return false;
    }
    this.spent += 1;
    return true;
  }

  /** True when this is the frame's first move, and a refill is to be asked for. */
  get isFresh(): boolean {
    return this.spent === 1;
  }

  /** A new frame: the budget is whole again. True when a refused move is owed. */
  refill(): boolean {
    const owed = this.owed;
    this.spent = 0;
    this.owed = false;
    return owed;
  }
}
