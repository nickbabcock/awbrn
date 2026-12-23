import { env } from "cloudflare:workers";
import { closeLobbiesOf } from "#/matches/matches.server.ts";
import { getMatchStub } from "#/matches/match_service.ts";
import { withdrawFromRanked } from "#/matchmaking/matchmaking.server.ts";
import { getPlayerStub } from "#/players/player_service.ts";
import { logFailure } from "#/server_log.ts";
import { isBanned } from "./ban.ts";

export interface EndedSession {
  id: string;
  userId: string;
}

export interface UpdatedUser {
  id: string;
  banned?: boolean | null;
  banExpires?: Date | string | number | null;
}

/** Close the sockets opened under a session, once its row is deleted. */
export function closeEndedSessionSockets(session: EndedSession): Promise<void> {
  return closeSessionSockets(session.userId, [session.id]);
}

/**
 * Sockets on matches the user only watches are not reached. They cannot act,
 * and are refused when they reconnect.
 */
async function closeSessionSockets(userId: string, sessionIds: string[]): Promise<void> {
  const { results } = await env.DB.prepare(`
    SELECT DISTINCT mp.matchId
    FROM match_participants mp
    JOIN matches m ON m.id = mp.matchId
    WHERE mp.userId = ? AND m.phase IN ('starting', 'active')
  `)
    .bind(userId)
    .all<{ matchId: string }>();

  const closes = await Promise.allSettled([
    getPlayerStub(userId).closeSessionSockets(sessionIds),
    ...results.map(({ matchId }) => getMatchStub(matchId).closeSessionSockets(sessionIds)),
  ]);
  for (const close of closes) {
    if (close.status === "rejected") {
      logFailure("auth.session_close_failed", { userId }, close.reason);
    }
  }
}

/**
 * Carry out a ban, given a user row that was just written; it does nothing if
 * the user is not banned. The sockets are closed here because the plugin
 * reports at most a hundred of the sessions it then revokes.
 */
export async function withdrawBannedUser(user: UpdatedUser, now = new Date()): Promise<void> {
  const banExpires = user.banExpires == null ? user.banExpires : new Date(user.banExpires);
  if (!isBanned(user.banned, banExpires, now)) return;

  const results = await Promise.allSettled([
    closeAllSockets(user.id),
    withdrawFromRanked(env.DB, user.id, now),
    closeLobbiesOf(user.id, now),
  ]);
  for (const result of results) {
    if (result.status === "rejected") {
      logFailure("auth.ban_failed", { userId: user.id }, result.reason);
    }
  }
}

async function closeAllSockets(userId: string): Promise<void> {
  const { results } = await env.DB.prepare("SELECT id FROM session WHERE userId = ?")
    .bind(userId)
    .all<{ id: string }>();
  await closeSessionSockets(
    userId,
    results.map((row) => row.id),
  );
}
