import { useCallback } from "react";
import { stopForSite } from "#/sockets/reconnecting_socket.ts";
import { socketStatus, socketStop, type SocketStatus } from "#/sockets/socket_machine.ts";
import { useReconnectingSocket } from "#/sockets/use_reconnecting_socket.ts";
import type { MatchConnection } from "./components/MatchFrame.tsx";
import {
  MATCH_SOCKET_CRASHED,
  MATCH_SOCKET_SUPERSEDED,
  MATCH_SOCKET_VOIDED,
  type MatchSocketStop,
  type MatchWebSocketMessage,
  type PlayerCommand,
  type ReviewRequest,
} from "./match_protocol.ts";

export interface MatchWebSocket {
  /**
   * Send one order, or one question about the match's past; returns whether
   * it was written to an open socket.
   *
   * Both go up the same socket because both are answered against the same
   * match, and the socket is what says who is asking.
   */
  sendMessage: (message: PlayerCommand | ReviewRequest) => boolean;
  /**
   * Retry immediately instead of waiting out the backoff, or past a stop for
   * good: only this, or a reload, opens a stopped socket again.
   */
  reconnect: () => void;
}

/** Where a match's socket is, with the invite link's slug, if any. */
export function matchSocketPath(matchId: string, joinSlug: string | null): string {
  const path = `/api/matches/${matchId}/ws`;
  return joinSlug === null ? path : `${path}?${new URLSearchParams({ join: joinSlug })}`;
}

/**
 * The connection as the page shows it. A socket stopped for good is neither
 * reconnecting nor refused: its notice says why, and what to do.
 */
export function matchConnection(socket: {
  isSignedOut: boolean;
  status: SocketStatus;
  stopped: MatchSocketStop | null;
  /** Whether a connection has opened since the page did. */
  hasConnected: boolean;
  /** Whether a connection has failed since the page opened. */
  isRefused: boolean;
}): MatchConnection {
  if (socket.isSignedOut || socket.stopped === "signedOut") return "signedOut";
  if (socket.stopped !== null) return "stopped";
  if (socket.status === "connected") return "connected";
  if (socket.hasConnected) return "reconnecting";
  return socket.isRefused ? "refused" : "connecting";
}

/** Why a socket closed with `code` stops for good; `null` retries it. */
export function stopForClose(code: number): MatchSocketStop | null {
  if (code === MATCH_SOCKET_SUPERSEDED) return "superseded";
  if (code === MATCH_SOCKET_CRASHED) return "crashed";
  if (code === MATCH_SOCKET_VOIDED) return "voided";
  return stopForSite(code);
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
  onStatus?: (status: SocketStatus, stopped: MatchSocketStop | null) => void,
): MatchWebSocket {
  const socket = useReconnectingSocket(
    isEnabled ? matchSocketPath(matchId, joinSlug) : null,
    stopForClose,
    {
      // What the page shows may stop part-way through a message. The
      // connection stops with it, and says so, rather than playing on.
      receive: (data) => {
        if (!takeFrame(data, onMessage)) socket.halt("failed");
      },
      onState: (state) => onStatus?.(socketStatus(state), socketStop(state)),
    },
  );
  const sendMessage = useCallback(
    (message: PlayerCommand | ReviewRequest) => socket.send(JSON.stringify(message)),
    [socket],
  );
  return { sendMessage, reconnect: socket.reconnect };
}
