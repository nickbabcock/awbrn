/**
 * The moderation console's own reads: a player's record, and the people in a
 * match. Both are for staff, and both ask for the console again here.
 */

import { env } from "cloudflare:workers";
import { and, asc, desc, eq, inArray, or, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import type { Actor } from "#/auth/actor.ts";
import {
  mapRevisions,
  matchParticipants,
  matches,
  matchVoids,
  maps,
  moderationActions,
  user,
} from "#/db/global.ts";
import {
  logEntryColumns,
  playerColumns,
  requireConsole,
  toLogEntry,
  toModerationPlayer,
} from "./moderation.server.ts";
import {
  MODERATION_RECORD_LIMIT,
  type ModerationLogEntry,
  type ModerationMatchPlayers,
} from "./schemas.ts";

const db = drizzle(env.DB, {
  schema: { mapRevisions, maps, matches, matchParticipants, moderationActions, user },
});

/**
 * Every logged act on a player, on the maps they wrote, and on the matches
 * they opened, newest first.
 *
 * The log keeps no owner, so the maps and matches are found by their author
 * and creator now. Each branch is an `IN` on the subject index: a rank is
 * logged against a revision, `mapId:revision`, so those ids are built from
 * the revisions of their maps rather than cut out of every rank's id.
 */
export async function readPlayerRecord(
  actor: Actor,
  userId: string,
): Promise<ModerationLogEntry[]> {
  requireConsole(actor);
  const theirMaps = db.select({ id: maps.id }).from(maps).where(eq(maps.authorUserId, userId));
  const theirRevisions = db
    .select({ id: sql<string>`${mapRevisions.mapId} || ':' || ${mapRevisions.revision}` })
    .from(mapRevisions)
    .where(inArray(mapRevisions.mapId, theirMaps));
  const theirMatches = db
    .select({ id: matches.id })
    .from(matches)
    .where(eq(matches.creatorUserId, userId));

  const rows = await db
    .select(logEntryColumns)
    .from(moderationActions)
    .innerJoin(user, eq(user.id, moderationActions.actorUserId))
    .where(
      or(
        and(eq(moderationActions.subjectType, "user"), eq(moderationActions.subjectId, userId)),
        and(
          eq(moderationActions.subjectType, "map"),
          inArray(moderationActions.subjectId, theirMaps),
        ),
        and(
          eq(moderationActions.subjectType, "map_revision"),
          inArray(moderationActions.subjectId, theirRevisions),
        ),
        and(
          eq(moderationActions.subjectType, "match"),
          inArray(moderationActions.subjectId, theirMatches),
        ),
      ),
    )
    .orderBy(desc(moderationActions.createdAt), desc(moderationActions.id))
    .limit(MODERATION_RECORD_LIMIT)
    .all();

  return rows.map(toLogEntry);
}

/**
 * A match and the people in its seats, or null when there is no such match.
 *
 * Staff see every seat's real name, even in a ranked pairing whose players
 * the match page still withholds (`match_visibility.ts`): a complaint about a
 * match is a complaint about the people in it. Seats the server plays have
 * no user, so the join leaves them out.
 */
export async function readMatchPlayers(
  actor: Actor,
  matchId: string,
  now: Date = new Date(),
): Promise<ModerationMatchPlayers | null> {
  requireConsole(actor);
  const match = await db
    .select({
      matchId: matches.id,
      name: matches.name,
      phase: matches.phase,
      startedAt: matches.startedAt,
      completedAt: matches.completedAt,
      void: { publicReason: matchVoids.publicReason, voidedAt: matchVoids.voidedAt },
    })
    .from(matches)
    .leftJoin(matchVoids, eq(matchVoids.matchId, matches.id))
    .where(eq(matches.id, matchId))
    .get();
  if (!match) return null;

  const rows = await db
    .select(playerColumns)
    .from(matchParticipants)
    .innerJoin(user, eq(user.id, matchParticipants.userId))
    .where(eq(matchParticipants.matchId, matchId))
    .orderBy(asc(matchParticipants.slotIndex))
    .all();

  return {
    ...match,
    startedAt: match.startedAt?.toISOString() ?? null,
    completedAt: match.completedAt?.toISOString() ?? null,
    void: match.void && { ...match.void, voidedAt: match.void.voidedAt.toISOString() },
    players: rows.map((row) => toModerationPlayer(row, now)),
  };
}
