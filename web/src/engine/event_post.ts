import type { GameEvent } from "#/wasm/awbrn_wasm.js";

/**
 * What the worker tells the page of its boards, in the order it happened:
 * a batch of what one board said, or the mark that the engine took the
 * board the page numbered `asked`, from which the board before it says
 * nothing more. `crashed` is the last of all: what the engine crashed of.
 */
export type BoardNews =
  | { board: number; events: GameEvent[] }
  | { asked: number }
  | { crashed: { message: string; stack?: string } };

/**
 * Sends the engine's events to the page, each batch with the board it is of.
 *
 * One update reports its position, roster and day separately. Sent as one
 * message, the page redraws once for them rather than once for each, which is
 * what keeps it free to read a drag while the board follows it.
 *
 * The view goes at once, as the engine settles it, rather than after the
 * frame is drawn, and takes what the frame said before it along, so the page
 * reads the frame in the order the engine said it. The page and the worker
 * still present on frames of their own, so what the page sets beside the
 * board (a menu on its tile, the edge fades) may land a frame after
 * the canvas either way.
 *
 * The switch from one board to the next is said here, in the same order as
 * the events, rather than worked out by the page: once the engine takes a
 * board asked for (`asked`), what the board before it says is the past and
 * is dropped, until the board asked for opens (a `BoardOpened` event) or
 * fails to (a `BoardFailed` event). Every batch is of one board: a board
 * opening or failing sends what came before first, and starts a batch of
 * its own, with the host's number for the request it was loaded for.
 *
 * A board that failed, before it opened or after, as a live match whose
 * position could not be set up on it, says nothing more: the engine holds
 * no board, and what the failed one said on its way out is dropped too,
 * until the next board opens.
 */
export class EventPost {
  #pending: GameEvent[] | null = null;
  #generation = 0;
  /** The newest board the engine has taken, by the page's number. */
  #asked = 0;
  /** The newest board that opened or failed, by the page's number. */
  #settled = 0;
  /** The board settled last failed: nothing is heard until the next opens. */
  #isFailed = false;
  #heard: Promise<unknown> = Promise.resolve();
  readonly #deliver: (news: BoardNews) => unknown;

  /**
   * `deliver` hands what the boards said to the page; across the worker, it
   * settles once the page has run it.
   */
  constructor(deliver: (news: BoardNews) => unknown) {
    this.#deliver = deliver;
  }

  /** Whether `ticket` is newer than every board the engine has taken. */
  isNewest(ticket: number): boolean {
    return ticket > this.#asked;
  }

  /**
   * The engine took the board the page numbered `ticket`, newer than every
   * board taken before it (the worker refuses any other, see `isNewest`):
   * what the board before said goes first, and from here it is heard no
   * more.
   */
  asked(ticket: number): void {
    this.#flush();
    this.#asked = ticket;
    this.#heard = Promise.resolve(this.#deliver({ asked: ticket }));
  }

  post(event: GameEvent): void {
    if (event.type === "BoardOpened" || event.type === "BoardFailed") {
      // Only the board taken last opens or fails: the engine takes the
      // newest board asked for before anything of an older one can open.
      this.#flush();
      this.#generation = event.generation;
      this.#settled = event.generation;
      this.#isFailed = event.type === "BoardFailed";
    } else if (this.#settled < this.#asked || this.#isFailed) {
      // Said by the board on its way out, after another was taken or as it
      // failed.
      return;
    }
    if (this.#pending === null) {
      this.#pending = [];
      queueMicrotask(() => this.#flush());
    }
    this.#pending.push(event);
    if (event.type === "BoardView") this.#flush();
  }

  /**
   * Settles once the page has run every event posted so far. A command
   * settles after it, so its caller reads the page as the engine left it.
   * Calls and their events cross the worker on separate ports, which keep no
   * order between them, so the page's own word is waited for.
   */
  heard(): Promise<void> {
    this.#flush();
    return this.#heard.then(ignore, ignore);
  }

  #flush(): void {
    const events = this.#pending;
    if (events === null) return;
    this.#pending = null;
    this.#heard = Promise.resolve(this.#deliver({ board: this.#generation, events }));
  }
}

function ignore(): void {}
