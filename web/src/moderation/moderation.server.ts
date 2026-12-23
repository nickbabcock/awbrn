import { env } from "cloudflare:workers";
import { and, asc, desc, eq, lt, or, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import { mayGrant, outranks } from "#/auth/access.ts";
import type { Actor } from "#/auth/actor.ts";
import { isBanned } from "#/auth/ban.ts";
import { claimDisplayName, isDuplicateName, NAME_TAKEN } from "#/auth/display_name.server.ts";
import { displayNameKey } from "#/auth/display_name.ts";
import { maps, matches, moderationActions, user } from "#/db/global.ts";
import { MODERATION_CONSOLE_PERMISSIONS } from "./console_access.ts";
import { generateModerationId } from "./moderation_id.ts";
import {
  MODERATION_LOG_PAGE_SIZE,
  MODERATION_PLAYER_CONTENT_LIMIT,
  MODERATION_PLAYER_LOOKUP_LIMIT,
  type ModerationPlayer,
  type ModerationPlayerDetail,
  type ModerationAction,
  type ModerationDetails,
  type ModerationLogEntry,
  type ModerationLogRequest,
  type ModerationReversedAct,
  type ModerationSubject,
} from "./schemas.ts";

const db = drizzle(env.DB, { schema: { maps, matches, moderationActions, user } });

export interface ModerationEntryInput {
  actor: Actor;
  action: ModerationAction;
  subjectType: ModerationSubject;
  subjectId: string;
  reason: string;
  details?: ModerationDetails;
  now?: Date;
}

/**
 * The row that records an act, ready to insert.
 *
 * This builds values rather than writing them, so the caller puts the insert
 * in the same batch as the change it records. A batch on D1 is one
 * transaction: an act that lands without its record, or a record without its
 * act, is then not a state the database can reach.
 */
export function moderationEntry(
  input: ModerationEntryInput,
): typeof moderationActions.$inferInsert {
  return {
    id: generateModerationId(),
    actorUserId: input.actor.userId,
    action: input.action,
    subjectType: input.subjectType,
    subjectId: input.subjectId,
    reason: input.reason,
    details: input.details ?? null,
    createdAt: input.now ?? new Date(),
  };
}

/**
 * Record an act that changes nothing else in this database.
 *
 * Banning writes through the admin plugin and setting a role writes through
 * it too, so those two have no batch of ours to join.
 */
export async function logModeration(input: ModerationEntryInput): Promise<void> {
  await db.insert(moderationActions).values(moderationEntry(input));
}

/**
 * Stops an act on a user unless the actor stands above them.
 *
 * A moderator acts on players, and an admin on players and moderators. Nobody
 * acts on their own rank, so nobody acts on themselves either. The target's
 * role is read here, from the database, for the same reason the actor's is:
 * the session's copy can be minutes old.
 */
export async function requireOutranks(actor: Actor, targetUserId: string): Promise<void> {
  const target = await db
    .select({ role: user.role })
    .from(user)
    .where(eq(user.id, targetUserId))
    .get();
  if (!target) throw new Response("User not found", { status: 404 });
  if (!outranks(actor.role, target.role)) throw new Response("Forbidden", { status: 403 });
}

/** Stops a role being given by someone who stands below it. */
export function requireMayGrant(actor: Actor, role: string): void {
  if (!mayGrant(actor.role, role)) throw new Response("Forbidden", { status: 403 });
}

export interface RenameUserInput {
  actor: Actor;
  userId: string;
  name: string;
  reason: string;
}

/**
 * Give a player a new name, as staff who stand above them. It starts the
 * player's own wait, so they cannot take the old name straight back.
 *
 * The record is written first and reads the old name in the same transaction,
 * so it is right even when two renames are sent at once.
 */
export async function renameUser(
  input: RenameUserInput,
): Promise<{ ok: true; name: string } | { ok: false; error: { message: string } }> {
  await requireOutranks(input.actor, input.userId);
  const claim = await claimDisplayName(input.name, input.userId);
  if (!claim.ok) return claim;

  const isTarget = eq(user.id, input.userId);
  const current = await db.select({ name: user.name }).from(user).where(isTarget).get();
  if (current?.name === claim.name) {
    return { ok: false, error: { message: "They already have that name" } };
  }
  const now = new Date();

  try {
    await db.batch([
      db.insert(moderationActions).values({
        ...moderationEntry({
          actor: input.actor,
          action: "user.rename",
          subjectType: "user",
          subjectId: input.userId,
          reason: input.reason,
        }),
        details: sql`json_object('from', (select "name" from "user" where "id" = ${input.userId}), 'to', ${claim.name})`,
      }),
      db
        .update(user)
        .set({ name: claim.name, nameKey: claim.nameKey, nameChangedAt: now, updatedAt: now })
        .where(isTarget),
    ]);
  } catch (error) {
    if (isDuplicateName(error)) return NAME_TAKEN;
    throw error;
  }
  return { ok: true, name: claim.name };
}

/**
 * What a logged act's subject is called now, read beside the row.
 *
 * Each arm is a primary-key lookup, so this costs one probe a row on a page
 * that is at most a page long. A map revision's id is `mapId:revision`, and
 * it is named for its map.
 */
const subjectName = sql<string | null>`case ${moderationActions.subjectType}
  when 'user' then (select "name" from "user" where "id" = ${moderationActions.subjectId})
  when 'map' then (select "name" from "maps" where "id" = ${moderationActions.subjectId})
  when 'map_revision' then (select "name" from "maps" where "id" = substr(${moderationActions.subjectId}, 1, instr(${moderationActions.subjectId}, ':') - 1))
  when 'match' then (select "name" from "matches" where "id" = ${moderationActions.subjectId})
end`;

/**
 * For an unban or a map put back, the act it undid: the latest ban or hide on
 * the same subject that came before it, as JSON. Null for every other act.
 *
 * Times are kept to the second, so two acts in one second are told apart by
 * rowid, which SQLite hands out in the order rows are written. The ids are
 * random and say nothing of order; they only break ties for paging.
 *
 * The subject index answers it, since every index ends in the rowid, and only
 * reversal rows ask.
 */
const reversedAct = sql<
  string | null
>`case when ${moderationActions.action} in ('user.unban', 'map.unhide') then (
  select json_object('id', r."id", 'actorName', ru."name", 'createdAt', r."createdAt")
  from "moderation_actions" r
  inner join "user" ru on ru."id" = r."actorUserId"
  where r."subjectType" = ${moderationActions.subjectType}
    and r."subjectId" = ${moderationActions.subjectId}
    and r."action" = case ${moderationActions.action} when 'user.unban' then 'user.ban' else 'map.hide' end
    and (r."createdAt" < ${moderationActions.createdAt}
      or (r."createdAt" = ${moderationActions.createdAt} and r.rowid < "moderation_actions".rowid))
  order by r."createdAt" desc, r.rowid desc
  limit 1
) end`;

/**
 * The columns of a log row as a screen reads it. Named one by one, so the
 * actor's email and anything else on `user` stays out.
 */
export const logEntryColumns = {
  id: moderationActions.id,
  actorUserId: moderationActions.actorUserId,
  actorName: user.name,
  action: moderationActions.action,
  subjectType: moderationActions.subjectType,
  subjectId: moderationActions.subjectId,
  reason: moderationActions.reason,
  details: moderationActions.details,
  createdAt: moderationActions.createdAt,
  subjectName,
  reversedAct,
};

type LogEntryRow = {
  id: string;
  actorUserId: string;
  actorName: string;
  action: ModerationAction;
  subjectType: ModerationSubject;
  subjectId: string;
  reason: string;
  details: ModerationDetails | null;
  createdAt: Date;
  subjectName: string | null;
  reversedAct: string | null;
};

export function toLogEntry(row: LogEntryRow): ModerationLogEntry {
  const { reversedAct: reversed, ...rest } = row;
  return {
    ...rest,
    details: row.details ?? null,
    createdAt: row.createdAt.toISOString(),
    reverses: reversed === null ? null : toReversedAct(reversed),
  };
}

function toReversedAct(json: string): ModerationReversedAct {
  const parsed = JSON.parse(json) as { id: string; actorName: string; createdAt: number };
  return {
    id: parsed.id,
    actorName: parsed.actorName,
    createdAt: new Date(parsed.createdAt * 1000).toISOString(),
  };
}

/**
 * The log, newest first, narrowed to a subject or to an actor, and paged by
 * the last row read.
 */
export async function listModerationActions(
  request: ModerationLogRequest = {},
): Promise<ModerationLogEntry[]> {
  const before = request.before;
  const filters = [
    request.subjectType ? eq(moderationActions.subjectType, request.subjectType) : undefined,
    request.subjectId ? eq(moderationActions.subjectId, request.subjectId) : undefined,
    request.actorUserId ? eq(moderationActions.actorUserId, request.actorUserId) : undefined,
    before
      ? or(
          lt(moderationActions.createdAt, new Date(before.createdAt)),
          and(
            eq(moderationActions.createdAt, new Date(before.createdAt)),
            lt(moderationActions.id, before.id),
          ),
        )
      : undefined,
  ].filter((filter) => filter !== undefined);

  const rows = await db
    .select(logEntryColumns)
    .from(moderationActions)
    .innerJoin(user, eq(user.id, moderationActions.actorUserId))
    .where(filters.length === 0 ? undefined : and(...filters))
    .orderBy(desc(moderationActions.createdAt), desc(moderationActions.id))
    .limit(request.limit ?? MODERATION_LOG_PAGE_SIZE)
    .all();

  return rows.map(toLogEntry);
}

/**
 * Stops a console read unless the actor may open the console.
 *
 * The server function's middleware asks the same thing first. Asking again
 * here keeps the answer with the query, where a test can reach it.
 */
export function requireConsole(actor: Actor): void {
  if (!actor.can(MODERATION_CONSOLE_PERMISSIONS)) {
    throw new Response("Forbidden", { status: 403 });
  }
}

export const playerColumns = {
  id: user.id,
  name: user.name,
  role: user.role,
  banned: user.banned,
  banReason: user.banReason,
  banExpires: user.banExpires,
  createdAt: user.createdAt,
};

export type PlayerRow = {
  id: string;
  name: string;
  role: string | null;
  banned: boolean | null;
  banReason: string | null;
  banExpires: Date | null;
  createdAt: Date;
};

export function toModerationPlayer(row: PlayerRow, now: Date): ModerationPlayer {
  return {
    id: row.id,
    name: row.name,
    role: row.role ?? "user",
    banned: isBanned(row.banned, row.banExpires, now),
    banReason: row.banReason,
    banExpires: row.banExpires?.toISOString() ?? null,
    joinedAt: row.createdAt.toISOString(),
  };
}

/**
 * Players whose id is the query, or whose name holds it, whatever the case,
 * accents or separators. The name is searched as shown too, because the key
 * folds "rn" into one letter and a query can end between the two.
 *
 * An exact id comes first, then an exact name, then the rest by name. The
 * name match is a scan, which is fine for a screen only staff open.
 */
export async function findPlayersForModeration(
  actor: Actor,
  query: string,
  now: Date = new Date(),
): Promise<ModerationPlayer[]> {
  requireConsole(actor);
  const text = query.trim();
  if (text.length === 0) return [];
  const lowered = sqliteLower(text);
  // Separators alone have an empty key, which would match every name.
  const key = displayNameKey(text) || lowered;

  const rows = await db
    .select(playerColumns)
    .from(user)
    .where(
      or(
        eq(user.id, text),
        sql`instr(lower(${user.name}), ${lowered}) > 0`,
        sql`instr(${user.nameKey}, ${key}) > 0`,
      ),
    )
    .orderBy(
      sql`case when ${user.id} = ${text} then 0 when lower(${user.name}) = ${lowered} or ${user.nameKey} = ${key} then 1 else 2 end`,
      asc(user.name),
      asc(user.id),
    )
    .limit(MODERATION_PLAYER_LOOKUP_LIMIT)
    .all();

  return rows.map((row) => toModerationPlayer(row, now));
}

/**
 * Lower case as SQLite's `lower()` makes it, which folds only A to Z. Folding
 * the search with JavaScript's fuller rules would leave a name such as
 * "Éric" unmatched by its own exact text.
 */
export function sqliteLower(text: string): string {
  return text.replace(/[A-Z]/g, (letter) => letter.toLowerCase());
}

/**
 * One player, with the maps they wrote and the lobbies they hold open, or
 * null when there is no such player.
 *
 * Hidden maps are listed too, so a moderator can put one back.
 */
export async function readPlayerForModeration(
  actor: Actor,
  userId: string,
  now: Date = new Date(),
): Promise<ModerationPlayerDetail | null> {
  requireConsole(actor);
  const row = await db.select(playerColumns).from(user).where(eq(user.id, userId)).get();
  if (!row) return null;

  const [mapRows, lobbyRows] = await Promise.all([
    db
      .select({ mapId: maps.id, name: maps.name, hiddenAt: maps.hiddenAt })
      .from(maps)
      .where(eq(maps.authorUserId, userId))
      .orderBy(desc(maps.createdAt), desc(maps.id))
      .limit(MODERATION_PLAYER_CONTENT_LIMIT)
      .all(),
    db
      .select({
        matchId: matches.id,
        name: matches.name,
        isPrivate: matches.isPrivate,
        createdAt: matches.createdAt,
      })
      .from(matches)
      .where(and(eq(matches.creatorUserId, userId), eq(matches.phase, "lobby")))
      .orderBy(desc(matches.createdAt), desc(matches.id))
      .limit(MODERATION_PLAYER_CONTENT_LIMIT)
      .all(),
  ]);

  return {
    player: toModerationPlayer(row, now),
    maps: mapRows.map((map) => ({ ...map, hiddenAt: map.hiddenAt?.toISOString() ?? null })),
    lobbies: lobbyRows.map((lobby) => ({
      ...lobby,
      createdAt: lobby.createdAt.toISOString(),
    })),
  };
}
