import type { GameEvent } from "#/wasm/awbrn_wasm.js";

/**
 * Sends the engine's events to the page.
 *
 * One update reports its position, roster and day separately. Sent as one
 * message, the page redraws once for them rather than once for each, which is
 * what keeps it free to read a drag while the board follows it.
 *
 * The view alone goes at once, as the engine settles it, rather than after
 * the frame is drawn. The page and the worker still present on frames of
 * their own, so what the page sets beside the board (a menu on its tile, the
 * frame round the map) may land a frame after the canvas either way.
 */
export class EventPost {
  #pending: GameEvent[] | null = null;
  #heard: Promise<unknown> = Promise.resolve();
  readonly #deliver: (events: GameEvent[]) => unknown;

  /**
   * `deliver` hands a batch to the page; across the worker, it settles once
   * the page has run it.
   */
  constructor(deliver: (events: GameEvent[]) => unknown) {
    this.#deliver = deliver;
  }

  post(event: GameEvent): void {
    if (event.type === "BoardView") {
      this.#send([event]);
      return;
    }
    if (this.#pending === null) {
      this.#pending = [];
      queueMicrotask(() => this.#flush());
    }
    this.#pending.push(event);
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
    this.#send(events);
  }

  #send(events: GameEvent[]): void {
    this.#heard = Promise.resolve(this.#deliver(events));
  }
}

function ignore(): void {}
