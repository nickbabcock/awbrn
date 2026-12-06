import type { GameEvent } from "#/wasm/awbrn_wasm.js";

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
 * board (a menu on its tile, the frame round the map) may land a frame after
 * the canvas either way.
 *
 * Every batch is of one board: a board opening (a `BoardOpened` event), or
 * failing to (a `BoardFailed` event), sends what the last board said first,
 * and starts a batch of its own, with the host's number for the request it
 * was loaded for. The page drops a batch of a board older than the one it
 * asked for last.
 */
export class EventPost {
  #pending: GameEvent[] | null = null;
  #generation = 0;
  #heard: Promise<unknown> = Promise.resolve();
  readonly #deliver: (generation: number, events: GameEvent[]) => unknown;

  /**
   * `deliver` hands a batch, and the board it is of, to the page; across the
   * worker, it settles once the page has run it.
   */
  constructor(deliver: (generation: number, events: GameEvent[]) => unknown) {
    this.#deliver = deliver;
  }

  post(event: GameEvent): void {
    if (event.type === "BoardOpened" || event.type === "BoardFailed") {
      this.#flush();
      this.#generation = event.generation;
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
    this.#heard = Promise.resolve(this.#deliver(this.#generation, events));
  }
}

function ignore(): void {}
