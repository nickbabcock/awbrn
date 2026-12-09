import type { Session } from "./session.ts";

/**
 * What a socket keeps of the session it was opened under.
 *
 * A socket is checked once, when it opens, and may then stay open for days.
 * Keeping the session's id is what lets ending the session (signing out, a
 * revocation, a ban) find and close it, and keeping the expiry is what stops
 * it outliving a session that simply ran out. Both are null on a socket
 * opened before sockets kept them, which is then treated as held by whichever
 * session of its user ends first.
 */
export interface SocketSession {
  sessionId: string | null;
  /** Milliseconds since the epoch. */
  sessionExpiresAt: number | null;
}

/**
 * The close code of a socket whose session has ended: 4000 and the HTTP
 * status an upgrade under that session would now get.
 *
 * The page reconnects after it as after any drop: a session that was only
 * refreshed opens a new socket, and one that was signed out, revoked or banned
 * is refused at the door.
 */
export const SOCKET_SESSION_ENDED = 4001;

export function socketSessionOf(session: Session): SocketSession {
  return {
    sessionId: session.session.id,
    sessionExpiresAt: new Date(session.session.expiresAt).getTime(),
  };
}

/** The socket session stored on a socket, read back from what was stored. */
export function readSocketSession(value: Partial<SocketSession> | null | undefined): SocketSession {
  return {
    sessionId: typeof value?.sessionId === "string" ? value.sessionId : null,
    sessionExpiresAt: typeof value?.sessionExpiresAt === "number" ? value.sessionExpiresAt : null,
  };
}

/** Whether the session a socket was opened under has run out by `now`. */
export function socketSessionExpired(socket: SocketSession, now: number = Date.now()): boolean {
  return socket.sessionExpiresAt !== null && socket.sessionExpiresAt <= now;
}

/** Whether ending the sessions `sessionIds` ends this socket. */
export function socketHeldBySession(socket: SocketSession, sessionIds: readonly string[]): boolean {
  return socket.sessionId === null || sessionIds.includes(socket.sessionId);
}

/**
 * The sessions a durable object has been told have ended.
 *
 * An upgrade reads the session, then waits on more before it accepts the
 * socket, and the object answers other calls while it waits. A session ended
 * in that gap has no socket to close yet, so the upgrade asks here just before
 * it accepts. Kept in memory: an object is not evicted in the middle of a
 * request, and an object that wakes later reads the session afresh anyway.
 */
export class EndedSessions {
  private readonly ids = new Set<string>();

  add(sessionIds: readonly string[]): void {
    for (const id of sessionIds) this.ids.add(id);
  }

  /** Whether a socket about to be accepted under `socket` must be refused. */
  refuses(socket: SocketSession): boolean {
    return socket.sessionId !== null && this.ids.has(socket.sessionId);
  }
}

/** Close a socket because its session ended, if it is not closed already. */
export function closeForEndedSession(ws: WebSocket): void {
  try {
    ws.close(SOCKET_SESSION_ENDED, "signed out");
  } catch {
    // Already closed.
  }
}
