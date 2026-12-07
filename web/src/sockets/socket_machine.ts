/**
 * The machine of a socket the page keeps open to the site: it opens one, opens
 * another after a drop, waiting longer after each try that fails, and stops
 * for good on a close nothing but the player can get past (a page of an old
 * build, say). The match's socket and the player's own both run on it, through
 * `ReconnectingSocket`; why a socket stops for good (`Stop`) is theirs.
 */

/**
 * Where a socket stands, as the page reads it:
 * - `disabled`: none is wanted, as for somebody signed out, so none failed.
 * - `disconnected`: it dropped and waits to try again, or stopped for good.
 */
export type SocketStatus = "disabled" | "connecting" | "connected" | "disconnected";

/**
 * The socket. `retries` counts the tries since one last opened, which is what
 * the wait before the next is reckoned from.
 */
export type SocketState<Stop extends string> =
  | { phase: "disabled" }
  | { phase: "connecting"; retries: number }
  | { phase: "connected" }
  /** It dropped, and the next try waits out its backoff. */
  | { phase: "waiting"; retries: number }
  /** It closed for good: only a reconnect, or a reload, opens another. */
  | { phase: "stopped"; stop: Stop };

export type SocketEvent<Stop extends string> =
  /** The page wants a socket: a fresh one opens, in place of any it had. */
  | { type: "enable" }
  /** The page wants none: what it had is let go. */
  | { type: "disable" }
  /** The player asks to try now, past a backoff or a stop. */
  | { type: "reconnect" }
  /** A dropped socket is worth trying now, but one stopped for good is not. */
  | { type: "wake" }
  /** The backoff ran out. */
  | { type: "retry" }
  | { type: "opened" }
  /** The socket closed itself, for good if `stop` says why. */
  | { type: "closed"; stop: Stop | null }
  /** The page stops the socket for good. */
  | { type: "stop"; stop: Stop };

export type SocketEffect =
  | { type: "open" }
  /** Let the socket go, and close it: its own close is not heard. */
  | { type: "close" }
  /** Retry once the backoff for `retries` runs out. */
  | { type: "schedule"; retries: number }
  /** Forget the retry scheduled. */
  | { type: "cancel" };

export interface SocketStep<Stop extends string> {
  state: SocketState<Stop>;
  effects: SocketEffect[];
}

export const DISABLED = { phase: "disabled" } as const;

const BASE_RETRY_MS = 1_000;
const MAX_RETRY_MS = 30_000;

/**
 * How long to wait before a try that `retries` tries have gone before, give
 * or take a fifth, so tabs that dropped together do not come back together.
 */
export function retryDelay(retries: number, random: number = Math.random()): number {
  const delay = Math.min(BASE_RETRY_MS * 2 ** retries, MAX_RETRY_MS);
  return delay + delay * 0.2 * random;
}

export function socketStatus(state: SocketState<string>): SocketStatus {
  switch (state.phase) {
    case "disabled":
    case "connecting":
    case "connected":
      return state.phase;
    case "waiting":
    case "stopped":
      return "disconnected";
    default:
      return state satisfies never;
  }
}

/** Why the socket stopped for good, or `null` while it has not. */
export function socketStop<Stop extends string>(state: SocketState<Stop>): Stop | null {
  return state.phase === "stopped" ? state.stop : null;
}

/** What letting go of the socket in `state` takes. */
function letGo(state: SocketState<string>): SocketEffect[] {
  switch (state.phase) {
    case "connecting":
    case "connected":
      return [{ type: "close" }];
    case "waiting":
      return [{ type: "cancel" }];
    case "disabled":
    case "stopped":
      return [];
    default:
      return state satisfies never;
  }
}

function open<Stop extends string>(state: SocketState<Stop>): SocketStep<Stop> {
  return {
    state: { phase: "connecting", retries: 0 },
    effects: [...letGo(state), { type: "open" }],
  };
}

export function step<Stop extends string>(
  state: SocketState<Stop>,
  event: SocketEvent<Stop>,
): SocketStep<Stop> {
  const same = { state, effects: [] };
  switch (event.type) {
    case "enable":
      return open(state);
    case "disable":
      return { state: DISABLED, effects: letGo(state) };
    case "reconnect":
      return state.phase === "disabled" ? same : open(state);
    case "wake":
      return state.phase === "waiting" ? open(state) : same;
    case "retry":
      return state.phase === "waiting"
        ? { state: { phase: "connecting", retries: state.retries }, effects: [{ type: "open" }] }
        : same;
    case "opened":
      return state.phase === "connecting" ? { state: { phase: "connected" }, effects: [] } : same;
    case "closed": {
      if (state.phase !== "connecting" && state.phase !== "connected") return same;
      if (event.stop !== null)
        return { state: { phase: "stopped", stop: event.stop }, effects: [] };
      const retries = state.phase === "connecting" ? state.retries : 0;
      return {
        state: { phase: "waiting", retries: retries + 1 },
        effects: [{ type: "schedule", retries }],
      };
    }
    case "stop":
      return state.phase === "disabled" || state.phase === "stopped"
        ? same
        : { state: { phase: "stopped", stop: event.stop }, effects: letGo(state) };
    default:
      return event satisfies never;
  }
}
