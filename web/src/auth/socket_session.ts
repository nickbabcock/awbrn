import { closeSocket } from "#/sockets/socket_limits.ts";
import type { Session } from "./session.ts";

/**
 * What a socket keeps of the session it was opened under. A socket is checked
 * only when it opens, so ending the session has to find it and close it.
 */
export interface SocketSession {
  sessionId: string;
}

/** The page reconnects only if somebody is signed in now. */
export const SOCKET_SESSION_ENDED = 4001;

export function socketSessionOf(session: Session): SocketSession {
  return { sessionId: session.session.id };
}

export function socketHeldBySession(socket: SocketSession, sessionIds: readonly string[]): boolean {
  return sessionIds.includes(socket.sessionId);
}

/**
 * The sessions a durable object has been told have ended.
 *
 * An upgrade awaits other work between reading the session and accepting the
 * socket. A session that ends in that gap has no socket to close yet, so the
 * upgrade checks here just before it accepts. Memory is enough, since an
 * object is not evicted in the middle of a request.
 */
export class EndedSessions {
  private readonly ids = new Set<string>();

  add(sessionIds: readonly string[]): void {
    for (const id of sessionIds) this.ids.add(id);
  }

  refuses(socket: SocketSession): boolean {
    return this.ids.has(socket.sessionId);
  }
}

export function closeForEndedSession(ws: WebSocket): void {
  closeSocket(ws, SOCKET_SESSION_ENDED, "signed out");
}

/**
 * Opens a socket only to close it. A page cannot read the status of a refused
 * upgrade, so it would retry for as long as its tab is open.
 */
export function signedOutUpgrade(): Response {
  const { 0: client, 1: server } = new WebSocketPair();
  server.accept();
  closeForEndedSession(server);
  return new Response(null, { status: 101, webSocket: client });
}
