import { useCallback, useEffect, useRef, useState } from "react";
import { BUILD_ID, BUILD_ID_PARAM } from "#/build_id.ts";
import type { MatchConnection } from "./components/MatchFrame.tsx";
import {
  MATCH_SOCKET_STALE,
  MATCH_SOCKET_SUPERSEDED,
  type MatchSocketStop,
  type MatchWebSocketMessage,
  type MatchWebSocketStatus,
  type PlayerCommand,
  type ReviewRequest,
} from "./match_protocol.ts";

export interface MatchWebSocket {
  status: MatchWebSocketStatus;
  /**
   * Why the socket stopped for good, if it has. It is not retried on its own:
   * only {@link MatchWebSocket.reconnect}, or a reload, opens it again.
   */
  stopped: MatchSocketStop | null;
  /** Returns whether the command was written to an open socket. */
  /**
   * Send one order, or one question about the match's past.
   *
   * Both go up the same socket because both are answered against the same
   * match, and the socket is what says who is asking.
   */
  sendMessage: (message: PlayerCommand | ReviewRequest) => boolean;
  /**
   * Retry immediately instead of waiting out the backoff, which reaches 30
   * seconds. A player who can see the connection is down should not have to
   * wait for a timer they cannot see.
   */
  reconnect: () => void;
}

const BASE_RECONNECT_DELAY_MS = 1_000;
const MAX_RECONNECT_DELAY_MS = 30_000;

/** The address of a match's socket, naming this page's build. */
export function matchSocketUrl(
  page: Pick<Location, "protocol" | "host">,
  matchId: string,
  joinSlug: string | null,
): URL {
  const protocol = page.protocol === "https:" ? "wss:" : "ws:";
  const url = new URL(`${protocol}//${page.host}/api/matches/${matchId}/ws`);
  url.searchParams.set(BUILD_ID_PARAM, BUILD_ID);
  if (joinSlug !== null) {
    url.searchParams.set("join", joinSlug);
  }
  return url;
}

/**
 * The connection as the page shows it. A socket stopped for good is neither
 * reconnecting nor refused: its notice says why, and what to do.
 */
export function matchConnection(socket: {
  isSignedOut: boolean;
  status: MatchWebSocketStatus;
  stopped: MatchSocketStop | null;
  /** Whether a connection has opened since the page did. */
  hasConnected: boolean;
  /** Whether a connection has failed since the page opened. */
  isRefused: boolean;
}): MatchConnection {
  if (socket.isSignedOut) return "signedOut";
  if (socket.stopped !== null) return "stopped";
  if (socket.status === "connected") return "connected";
  if (socket.hasConnected) return "reconnecting";
  return socket.isRefused ? "refused" : "connecting";
}

/** Why a socket closed with `code` stops for good; `null` retries it. */
export function stopForClose(code: number): MatchSocketStop | null {
  if (code === MATCH_SOCKET_SUPERSEDED) return "superseded";
  if (code === MATCH_SOCKET_STALE) return "stale";
  return null;
}

/**
 * Hand one frame to the page, and say whether the page took it. A frame that
 * is not JSON, or one the page throws on, is logged and not taken.
 */
export function takeFrame(data: string, onMessage: (msg: MatchWebSocketMessage) => void): boolean {
  let message: MatchWebSocketMessage;
  try {
    message = JSON.parse(data) as MatchWebSocketMessage;
  } catch (error) {
    console.error("The match sent a frame that is not JSON:", error);
    return false;
  }
  try {
    onMessage(message);
  } catch (error) {
    const type = (message as { type?: unknown } | null)?.type;
    console.error(`The page could not take the match's ${String(type)} message:`, error);
    return false;
  }
  return true;
}

/** What the socket last said of itself: its status, and why it stopped for good, if it did. */
export interface SocketStatus {
  status: MatchWebSocketStatus;
  stopped: MatchSocketStop | null;
}

/**
 * The socket's status as the hook keeps it. Each change merges into what the
 * socket last said, which goes to `show` for the page to render, and to the
 * listener `hear` gives, there and then: the listener hears every change in
 * the order the socket made it, between the frames it came between.
 */
export function socketStatusKeeper(
  show: (now: SocketStatus) => void,
  hear: () => ((status: MatchWebSocketStatus, stopped: MatchSocketStop | null) => void) | undefined,
): (next: Partial<SocketStatus>) => void {
  let now: SocketStatus = { status: "connecting", stopped: null };
  return (next) => {
    now = { ...now, ...next };
    show(now);
    hear()?.(now.status, now.stopped);
  };
}

/**
 * The match's socket. `isEnabled` false opens none: the server refuses a
 * viewer who is signed out, so there is nothing to wait on or retry.
 *
 * `joinSlug` is the invite link's, which is what lets somebody without a seat
 * watch a private match.
 *
 * `onStatus` hears each change of status as the socket makes it, in order
 * with the frames `onMessage` hears: the socket is open before its first
 * frame, and closed before the next socket's.
 */
export function useMatchWebSocket(
  matchId: string,
  onMessage: (msg: MatchWebSocketMessage) => void,
  isEnabled = true,
  joinSlug: string | null = null,
  onStatus?: (status: MatchWebSocketStatus, stopped: MatchSocketStop | null) => void,
): MatchWebSocket {
  const [status, setStatus] = useState<MatchWebSocketStatus>("connecting");
  const [stopped, setStopped] = useState<MatchSocketStop | null>(null);
  const onStatusRef = useRef(onStatus);
  onStatusRef.current = onStatus;
  const [report] = useState(() =>
    socketStatusKeeper(
      (now) => {
        setStatus(now.status);
        setStopped(now.stopped);
      },
      () => onStatusRef.current,
    ),
  );
  const wsRef = useRef<WebSocket | null>(null);
  const reconnectAttemptRef = useRef(0);
  const reconnectTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const unmountedRef = useRef(false);
  const onMessageRef = useRef(onMessage);
  onMessageRef.current = onMessage;

  const connect = useCallback(() => {
    if (unmountedRef.current || !isEnabled) return;
    if (wsRef.current?.readyState === WebSocket.CONNECTING) return;

    const ws = new WebSocket(matchSocketUrl(window.location, matchId, joinSlug));
    wsRef.current = ws;
    report({ status: "connecting" });

    ws.addEventListener("open", () => {
      if (unmountedRef.current || wsRef.current !== ws) return;
      reconnectAttemptRef.current = 0;
      report({ status: "connected" });
    });

    ws.addEventListener("message", (event: MessageEvent<string>) => {
      if (unmountedRef.current || wsRef.current !== ws) return;
      if (takeFrame(event.data, onMessageRef.current)) return;
      // What the page shows may stop part-way through a message. The
      // connection stops with it, and says so, rather than playing on.
      wsRef.current = null;
      ws.close();
      report({ status: "disconnected", stopped: "failed" });
    });

    ws.addEventListener("close", (event: CloseEvent) => {
      if (unmountedRef.current || wsRef.current !== ws) return;
      wsRef.current = null;
      const stop = stopForClose(event.code);
      report(
        stop === null ? { status: "disconnected" } : { status: "disconnected", stopped: stop },
      );
      if (stop !== null) return;
      const attempt = reconnectAttemptRef.current;
      const delay = Math.min(BASE_RECONNECT_DELAY_MS * 2 ** attempt, MAX_RECONNECT_DELAY_MS);
      const jitter = delay * 0.2 * Math.random();
      reconnectAttemptRef.current = attempt + 1;
      reconnectTimerRef.current = setTimeout(connect, delay + jitter);
    });

    ws.addEventListener("error", () => {
      if (unmountedRef.current || wsRef.current !== ws) return;
      report({ status: "error" });
      // close fires after error, which triggers the reconnect
    });
  }, [isEnabled, joinSlug, matchId, report]);

  useEffect(() => {
    unmountedRef.current = false;
    reconnectAttemptRef.current = 0;
    // A notice that another tab took over belongs to the socket this effect
    // last opened; a new match, invite or sign-in starts without it.
    report({ stopped: null });
    connect();

    return () => {
      unmountedRef.current = true;
      if (reconnectTimerRef.current !== null) {
        clearTimeout(reconnectTimerRef.current);
        reconnectTimerRef.current = null;
      }
      wsRef.current?.close();
      wsRef.current = null;
    };
  }, [connect, report]);

  const sendMessage = useCallback((message: PlayerCommand | ReviewRequest) => {
    const ws = wsRef.current;
    if (ws?.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(message));
      return true;
    }
    return false;
  }, []);

  const reconnect = useCallback(() => {
    if (reconnectTimerRef.current !== null) {
      clearTimeout(reconnectTimerRef.current);
      reconnectTimerRef.current = null;
    }
    // A hand-made attempt restarts the backoff, so a later drop retries
    // quickly again rather than inheriting the previous delay.
    reconnectAttemptRef.current = 0;
    report({ stopped: null });
    const ws = wsRef.current;
    wsRef.current = null;
    ws?.close();
    connect();
  }, [connect, report]);

  return { status, stopped, sendMessage, reconnect };
}
