import { createStore, type StoreApi } from "zustand/vanilla";
import { BUILD_ID, BUILD_ID_PARAM, SOCKET_STALE } from "#/build_id.ts";
import {
  DISABLED,
  retryDelay,
  socketStop,
  step,
  type SocketEffect,
  type SocketEvent,
  type SocketState,
} from "./socket_machine.ts";

/**
 * The interpreter of the socket's machine (`socket_machine.ts`): it holds the
 * one socket open, feeds the machine what the socket does and what the page
 * asks, and carries out what each step says. It is the only writer of its
 * store, and knows nothing about React.
 */

/** The address of a socket at `path` on the page's host, naming this page's build. */
export function socketUrl(page: Pick<Location, "protocol" | "host">, path: string): URL {
  const protocol = page.protocol === "https:" ? "wss:" : "ws:";
  const url = new URL(path, `${protocol}//${page.host}`);
  url.searchParams.set(BUILD_ID_PARAM, BUILD_ID);
  return url;
}

/** The stop every socket makes: a page of another build is told to reload. */
export function stopForStale(code: number): "stale" | null {
  return code === SOCKET_STALE ? "stale" : null;
}

/** What the page lends the socket while it is open. */
export interface SocketPorts {
  /** Take a frame. */
  receive: (data: string) => void;
  /** Hear that a socket opened, before its first frame. */
  opened?: () => void;
}

const UNBOUND: SocketPorts = { receive: () => {} };

/**
 * Whether any socket has been told the site has a new version, which this
 * page is not, and how many pages say so themselves. The page is told once,
 * whichever socket heard it first: by the page that says it, or else by the
 * site's frame.
 */
export const newVersion = createStore(() => ({ isOut: false, sayers: 0 }));

export class ReconnectingSocket<Stop extends string> {
  /** The machine's state. Each change is published as it is made, between the frames it came between. */
  readonly store: StoreApi<SocketState<Stop>> = createStore<SocketState<Stop>>()(() => DISABLED);
  private ws: WebSocket | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private url: URL | null = null;
  private ports: SocketPorts = UNBOUND;

  /**
   * `stopFor` says why a close `code` stops the socket for good, or `null`
   * to retry it; `connect` opens one.
   */
  constructor(
    private readonly stopFor: (code: number) => Stop | null,
    private readonly connect: (url: URL) => WebSocket = (url) => new WebSocket(url),
  ) {}

  /** Keep a socket open to `url`, in place of any other, until {@link end}. */
  start(url: URL, ports: SocketPorts): void {
    this.url = url;
    this.ports = ports;
    this.dispatch({ type: "enable" });
  }

  end(): void {
    this.dispatch({ type: "disable" });
    this.ports = UNBOUND;
  }

  /**
   * Try again now, past the backoff, which reaches 30 seconds, or a stop. A
   * player who can see the connection is down should not wait on a timer
   * they cannot see.
   */
  reconnect = (): void => this.dispatch({ type: "reconnect" });

  /** Try a dropped socket again now; one stopped for good stays stopped. */
  wake(): void {
    this.dispatch({ type: "wake" });
  }

  /** Stop the socket for good, as when the page cannot go on from a frame. */
  halt(stop: Stop): void {
    this.dispatch({ type: "stop", stop });
  }

  /** Write to the socket; false where it is not open. */
  send = (data: string): boolean => {
    if (this.ws?.readyState !== WebSocket.OPEN) return false;
    this.ws.send(data);
    return true;
  };

  private dispatch(event: SocketEvent<Stop>): void {
    const { state, effects } = step(this.store.getState(), event);
    // The socket is let go before the new state is told, so nobody who hears
    // it finds the old socket still current.
    for (const effect of effects) if (isLetGo(effect)) this.run(effect);
    if (state !== this.store.getState()) this.store.setState(state, true);
    if (socketStop(state) === "stale") newVersion.setState({ isOut: true });
    for (const effect of effects) if (!isLetGo(effect)) this.run(effect);
  }

  private run(effect: SocketEffect): void {
    switch (effect.type) {
      case "open":
        this.open();
        return;
      case "close": {
        const ws = this.ws;
        this.ws = null;
        ws?.close();
        return;
      }
      case "schedule":
        this.timer = setTimeout(() => {
          this.timer = null;
          this.dispatch({ type: "retry" });
        }, retryDelay(effect.retries));
        return;
      case "cancel":
        if (this.timer !== null) clearTimeout(this.timer);
        this.timer = null;
        return;
      default:
        effect satisfies never;
    }
  }

  private open(): void {
    if (this.url === null) return;
    const ws = this.connect(this.url);
    this.ws = ws;
    // A socket let go is not heard again: what it does is the past.
    ws.addEventListener("open", () => {
      if (this.ws !== ws) return;
      this.dispatch({ type: "opened" });
      this.ports.opened?.();
    });
    ws.addEventListener("message", (event: MessageEvent<string>) => {
      if (this.ws === ws) this.ports.receive(event.data);
    });
    ws.addEventListener("close", (event: CloseEvent) => {
      if (this.ws !== ws) return;
      this.ws = null;
      this.dispatch({ type: "closed", stop: this.stopFor(event.code) });
    });
    // An error is followed by a close, which is what the machine hears.
  }
}

function isLetGo(effect: SocketEffect): boolean {
  return effect.type === "close" || effect.type === "cancel";
}
