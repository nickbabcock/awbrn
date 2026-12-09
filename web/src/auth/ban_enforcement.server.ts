import { env } from "cloudflare:workers";
import { closeLobbiesOf } from "#/matches/matches.server.ts";
import { getMatchStub } from "#/matches/match_service.ts";
import { withdrawFromRanked } from "#/matchmaking/matchmaking.server.ts";
import { getPlayerStub } from "#/players/player_service.ts";
import { isBanned } from "./ban.ts";

/** The parts of a session row that ending it reads. */
export interface EndedSession {
  id: string;
  userId: string;
  expiresAt: Date | string | number;
}

/** The parts of a user row that a ban reads. */
export interface UpdatedUser {
  id: string;
  banned?: boolean | null;
  banExpires?: Date | string | number | null;
}

/**
 * Close the sockets a session held open, now that the session has ended.
 *
 * Every way a session ends deletes its row: signing out, a revocation, and a
 * ban, which revokes all of the user's. That makes the deletion the one place
 * this is done from. A socket was checked once, when it opened, so without
 * this it would carry on for as long as the tab stays open.
 *
 * A session that had already run out is skipped: its sockets close
 * themselves the next time they are used. So is a session that a ban revokes
 * when the ban has just closed every one of the user's sockets, once, and
 * every part of that close went through. When any part failed, each session
 * the ban revokes tries again here.
 *
 * Nothing here is allowed to fail the sign-out or the ban it follows, so a
 * failure is logged instead.
 */
export async function closeEndedSessionSockets(
  session: EndedSession,
  now = new Date(),
): Promise<void> {
  if (new Date(session.expiresAt).getTime() <= now.getTime()) return;

  if (closedByBan(session.userId, now)) return;

  try {
    await closeSessionSockets(session.userId, [session.id]);
  } catch (error) {
    console.error("Failed to close an ended session's sockets:", error);
  }
}

/**
 * Close a user's sockets opened under any of `sessionIds`, with one call to
 * each object that holds them: their player object, and each match they hold
 * a seat in that is under way. A socket on a match they only watch is not
 * reached from here; it can only watch, and is refused when it reconnects.
 * Returns whether every object was reached.
 */
async function closeSessionSockets(userId: string, sessionIds: string[]): Promise<boolean> {
  const { results } = await env.DB.prepare(`
    SELECT DISTINCT mp.matchId
    FROM match_participants mp
    JOIN matches m ON m.id = mp.matchId
    WHERE mp.userId = ? AND m.phase = 'active'
  `)
    .bind(userId)
    .all<{ matchId: string }>();

  const closes = await Promise.allSettled([
    getPlayerStub(userId).closeSessionSockets(sessionIds),
    ...results.map(({ matchId }) => getMatchStub(matchId).closeSessionSockets(userId, sessionIds)),
  ]);
  let reachedAll = true;
  for (const close of closes) {
    if (close.status === "rejected") {
      reachedAll = false;
      console.error("Failed to close an ended session's socket:", close.reason);
    }
  }
  return reachedAll;
}

/**
 * Users whose ban just closed every socket they held, until when that close
 * stands in for the one each revoked session would make.
 *
 * The plugin revokes a banned user's sessions in the same request that wrote
 * the ban, right after it, so the same isolate reads this back within the
 * moment it is kept for. A close that failed in any part is not recorded, and
 * each revoked session then closes its own sockets as any ending does.
 */
const banClosedUntil = new Map<string, number>();
const BAN_CLOSE_STANDS_MS = 60_000;

function closedByBan(userId: string, now: Date): boolean {
  const until = banClosedUntil.get(userId);
  if (until === undefined) return false;
  if (until > now.getTime()) return true;
  banClosedUntil.delete(userId);
  return false;
}

/**
 * Close every socket of a user who has just been banned, and take them out
 * of what other players wait on.
 *
 * This runs on every write to a user row, so a ban made by any path is
 * carried out, and does nothing for a write that leaves the user unbanned.
 * Their sockets are closed once, for all their sessions together, rather than
 * once for each session the ban then revokes. Their ranked seeks and pending
 * pairings are withdrawn and their lobbies closed. A failure is logged rather
 * than thrown, because the ban has already been written and the sessions are
 * revoked after this returns.
 */
export async function withdrawBannedUser(user: UpdatedUser, now = new Date()): Promise<void> {
  const banExpires = user.banExpires == null ? user.banExpires : new Date(user.banExpires);
  if (!isBanned(user.banned, banExpires, now)) return;

  const results = await Promise.allSettled([
    closeAllSockets(user.id, now),
    withdrawFromRanked(env.DB, user.id, now),
    closeLobbiesOf(user.id, now),
  ]);
  for (const result of results) {
    if (result.status === "rejected") {
      console.error("Failed to withdraw a banned user:", result.reason);
    }
  }
}

async function closeAllSockets(userId: string, now: Date): Promise<void> {
  const { results } = await env.DB.prepare("SELECT id FROM session WHERE userId = ?")
    .bind(userId)
    .all<{ id: string }>();
  const reachedAll = await closeSessionSockets(
    userId,
    results.map((row) => row.id),
  );
  if (!reachedAll) return;
  for (const [id, until] of banClosedUntil) {
    if (until <= now.getTime()) banClosedUntil.delete(id);
  }
  banClosedUntil.set(userId, now.getTime() + BAN_CLOSE_STANDS_MS);
}
