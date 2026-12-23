import { useEffect } from "react";
import {
  stopForSite,
  type ReconnectingSocket,
  type SiteStop,
} from "#/sockets/reconnecting_socket.ts";
import { socketStatus, type SocketStatus } from "#/sockets/socket_machine.ts";
import { useReconnectingSocket, useSocketState } from "#/sockets/use_reconnecting_socket.ts";
import type { PlayerSocketMessage } from "./player_protocol.ts";

/**
 * How often a held socket is pinged.
 *
 * The answer is written by the runtime without waking the player's durable
 * object, so this costs nothing to keep up and is only here to stop the
 * proxies between a tab and the edge from closing a socket they think is idle.
 */
const KEEPALIVE_INTERVAL_MS = 45_000;

type PlayerSocket = Pick<ReconnectingSocket<SiteStop>, "send" | "wake">;

/**
 * Tell the player's durable object whether the player can see this tab. A tab
 * coming back into view tries a socket that dropped while it was hidden now,
 * rather than wait out the backoff the player cannot see.
 */
export function showTab(socket: PlayerSocket, visible: boolean): void {
  socket.send(JSON.stringify({ type: "visibility", visible }));
  if (visible) socket.wake();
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
  const socket: ReconnectingSocket<SiteStop> = useReconnectingSocket(
    enabled ? "/api/player/ws" : null,
    stopForSite,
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
    document.addEventListener("visibilitychange", onVisibilityChange);
    const keepalive = setInterval(() => socket.send("ping"), KEEPALIVE_INTERVAL_MS);
    return () => {
      document.removeEventListener("visibilitychange", onVisibilityChange);
      clearInterval(keepalive);
    };
  }, [enabled, socket]);

  return useSocketState(socket, socketStatus);
}
