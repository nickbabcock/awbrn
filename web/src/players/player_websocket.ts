import { useEffect } from "react";
import { stopForStale, type ReconnectingSocket } from "#/sockets/reconnecting_socket.ts";
import { socketStatus, socketStop, type SocketStatus } from "#/sockets/socket_machine.ts";
import { useReconnectingSocket, useSocketState } from "#/sockets/use_reconnecting_socket.ts";
import { PLAYER_SOCKET_SUPERSEDED, type PlayerSocketMessage } from "./player_protocol.ts";

/**
 * How often a held socket is pinged.
 *
 * The answer is written by the runtime without waking the player's durable
 * object, so this costs nothing to keep up and is only here to stop the
 * proxies between a tab and the edge from closing a socket they think is idle.
 */
const KEEPALIVE_INTERVAL_MS = 45_000;

/**
 * Why the player's socket stops: a page of another build, or a tab closed
 * because the player opened too many others.
 */
type PlayerSocketStop = "stale" | "superseded";

type PlayerSocket = Pick<
  ReconnectingSocket<PlayerSocketStop>,
  "send" | "wake" | "reconnect" | "store"
>;

/**
 * How long after a tab opened in too many places was closed it tries again on
 * its own, if it was in view. One out of view does not.
 */
const SUPERSEDED_RETRY_MS = 60_000;

/**
 * Whether a socket that closed with `code` is tried again after the backoff.
 * One closed because the player opened too many others is not: it waits for
 * the tab to come into view or take the focus, so the tabs past the limit
 * settle rather than closing each other in turn. The host closes tabs out of
 * view first, so the one the player is reading is closed only when every
 * other is in view as well; that one also tries again after a minute
 * ({@link retrySuperseded}), in case it is never looked away from.
 */
export function retriesAfterClose(code: number): boolean {
  return code !== PLAYER_SOCKET_SUPERSEDED;
}

/** Why a socket that closed with `code` stops, or `null` to try it again. */
export function playerSocketStop(code: number): PlayerSocketStop | null {
  return stopForStale(code) ?? (retriesAfterClose(code) ? null : "superseded");
}

/**
 * Try the socket again now, for a tab the player has come back to: one that
 * dropped should not wait out the backoff the player cannot see, and one
 * closed for another tab is taken back. One stopped for a new version stays
 * stopped.
 */
export function resumeTab(socket: PlayerSocket): void {
  if (socketStop(socket.store.getState()) === "superseded") socket.reconnect();
  else socket.wake();
}

/**
 * Try again after a minute a socket closed for another tab while this one was
 * in view, until the returned function is called. A tab out of view waits to
 * be looked at instead.
 */
export function retrySuperseded(
  socket: PlayerSocket,
  isShown: () => boolean,
  random: () => number = Math.random,
): () => void {
  let timer: ReturnType<typeof setTimeout> | null = null;
  const cancel = () => {
    if (timer !== null) clearTimeout(timer);
    timer = null;
  };
  const unsubscribe = socket.store.subscribe((state) => {
    cancel();
    if (socketStop(state) !== "superseded" || !isShown()) return;
    const delay = SUPERSEDED_RETRY_MS + SUPERSEDED_RETRY_MS * 0.2 * random();
    timer = setTimeout(() => {
      timer = null;
      resumeTab(socket);
    }, delay);
  });
  return () => {
    unsubscribe();
    cancel();
  };
}

/**
 * Tell the player's durable object whether the player can see this tab. A tab
 * coming back into view tries its socket again now.
 */
export function showTab(socket: PlayerSocket, visible: boolean): void {
  socket.send(JSON.stringify({ type: "visibility", visible }));
  if (visible) resumeTab(socket);
}

function isTabShown(): boolean {
  return document.visibilityState === "visible";
}

/**
 * The socket a signed-in player holds for as long as a tab is open.
 *
 * There is one for the whole site rather than one for each match, so a player
 * hears that a match has moved without having it open. It reconnects on its
 * own, and a tab that is not being read says so, which is what decides whether
 * the player is sent a notification as well as told on the socket. A tab of
 * an old build is told so, and stops: the page asks to be reloaded, and the
 * counts it shows fall back to asking.
 */
export function usePlayerSocket(
  enabled: boolean,
  onMessage: (message: PlayerSocketMessage) => void,
): SocketStatus {
  const socket: ReconnectingSocket<PlayerSocketStop> = useReconnectingSocket(
    enabled ? "/api/player/ws" : null,
    playerSocketStop,
    {
      receive: (data) => {
        if (data === "pong") return;
        try {
          onMessage(JSON.parse(data) as PlayerSocketMessage);
        } catch {
          // ignore unparseable frames
        }
      },
      // The tab may have been hidden while the socket was down, so what the
      // durable object knows is corrected as soon as it can hear it.
      opened: () => showTab(socket, isTabShown()),
    },
  );

  useEffect(() => {
    if (!enabled) return;
    const onVisibilityChange = () => showTab(socket, isTabShown());
    const onFocus = () => {
      if (isTabShown()) resumeTab(socket);
    };
    document.addEventListener("visibilitychange", onVisibilityChange);
    window.addEventListener("focus", onFocus);
    const stopRetry = retrySuperseded(socket, isTabShown);
    const keepalive = setInterval(() => socket.send("ping"), KEEPALIVE_INTERVAL_MS);
    return () => {
      stopRetry();
      document.removeEventListener("visibilitychange", onVisibilityChange);
      window.removeEventListener("focus", onFocus);
      clearInterval(keepalive);
    };
  }, [enabled, socket]);

  return useSocketState(socket, socketStatus);
}
