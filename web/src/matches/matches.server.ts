import { env } from "cloudflare:workers";
import { coDisplayName, coRoster } from "#/co_roster.ts";
import { matchSettingsSchema } from "./schemas";
import { aiSeatName } from "./ai_profiles.ts";
import type {
  AiProfileId,
  MatchBrowseRequest,
  MatchBrowseResponse,
  MatchBrowseSeat,
  MatchBrowseSummary,
  MatchCreateRequest,
  MatchCreateResponse,
  MatchMutationRequest,
  MatchMutationResponse,
  MatchParticipantSnapshot,
  MatchPhase,
  MatchSettings,
  UnseededMatchSetup,
  MatchSnapshot,
  MatchHistoryEntry,
  MatchHistoryRequest,
  MatchHistoryResponse,
  MatchHistorySeat,
  MatchesAwaitingResponse,
  MyMatchesResponse,
  MyMatchSummary,
} from "./schemas";
import { groupMyMatchRows, ONGOING_MATCH_PHASES } from "./my_matches";
import {
  COMPLETED_MATCH_PHASE,
  decodeMatchHistoryCursor,
  encodeMatchHistoryCursor,
  MATCH_HISTORY_PAGE_SIZE,
} from "./match_history";
import { matchReplaysExist } from "./replay_archive";
import {
  MATCH_BROWSE_PAGE_SIZE,
  decodeMatchBrowseCursor,
  encodeMatchBrowseCursor,
} from "./match_browse";
import type { AwbrnMapDocument } from "#/maps/map_document.ts";
import { getFactionById } from "#/factions.ts";
import { findCatalogEntry, loadMapRevision, mapSlotFactionIds } from "#/maps/maps.server.ts";
import { err, ok, type MatchFailure, type MatchResult } from "./match_protocol";
import { resultError, UserFacingError } from "#/user_facing_error.ts";
import { generateMatchId, MATCH_NOT_FOUND } from "./match_id";
import { getMatchStub } from "./match_service";
import { banDraft, canonicalBans, leavesACo, ownBans, seatBans, seatListsFor } from "./co_bans";
import { moveSeat, teamsProblem } from "./teams";
import { labTiles } from "./unit_rules";
import { getMatchmakerStub } from "#/matchmaking/matchmaker_service.ts";
import { logFailure } from "#/server_log.ts";
import { mapUndefeatableFactionCodes } from "#/server_wasm.ts";
import { drizzle } from "drizzle-orm/d1";
import {
  and,
  asc,
  count,
  countDistinct,
  desc,
  eq,
  exists,
  gt,
  inArray,
  isNotNull,
  isNull,
  lt,
  ne,
  notExists,
  or,
  sql,
} from "drizzle-orm";
import {
  maps,
  matches,
  matchParticipants,
  matchResults,
  matchVoids,
  mapSources,
  moderationActions,
  pairings,
  ratingUpdates,
  user,
} from "#/db/global.ts";
import { publicMapName } from "#/maps/hidden_map.ts";
import { insertRuns } from "#/db/bind_limit.ts";
import type { Actor } from "#/auth/actor.ts";
import { moderationEntry } from "#/moderation/moderation.server.ts";
import {
  applyViewerVisibility,
  canViewMatch,
  type MatchReadAccess,
  maskClosedLobby,
  maskClosedLobbyFor,
} from "./match_visibility.ts";
import { LOBBY_QUOTA, LOBBY_QUOTA_REFUSAL } from "#/content_quotas.ts";

const db = drizzle(env.DB, {
  schema: {
    maps,
    matches,
    matchParticipants,
    matchResults,
    matchVoids,
    mapSources,
    moderationActions,
    ratingUpdates,
    user,
  },
});

const PUBLIC_MATCH_PHASE: MatchPhase = "lobby";
const STARTING_MATCH_PHASE: MatchPhase = "starting";
const ACTIVE_MATCH_PHASE: MatchPhase = "active";
const PENDING_MATCH_PHASE: MatchPhase = "pending";

interface MatchViewer {
  id: string;
  name: string;
}

type MatchActionDiagnostics =
  | "notFound"
  | "notLobby"
  | "invalidSlot"
  | "privateJoinRequired"
  | "slotTaken"
  | "armyTaken"
  | "hotseatDisabled";

type MatchRow = Awaited<ReturnType<typeof queryMatchRow>>;
type MatchParticipantRow = Awaited<ReturnType<typeof queryParticipantRows>>[number];
type MatchBrowseRow = Awaited<ReturnType<typeof queryBrowseRows>>[number];
type MyMatchRow = Awaited<ReturnType<typeof queryMyMatchRows>>[number];
type MatchHistoryRow = Awaited<ReturnType<typeof queryMatchHistoryRows>>[number];

/**
 * The commander a seat the server plays takes.
 *
 * Nobody is going to choose one, and a seat with no CO never readies, so the
 * match chooses. Derived from the match id and the seat rather than drawn at
 * random, so the same lobby always seats the same commanders and two
 * opponents in one match rarely share one.
 *
 * The seat's bans (All and its own) hold for it as for any seat.
 */
function chooseAiCo(banned: ReadonlySet<number>, matchId: string, slotIndex: number): number {
  const allowed = coRoster.filter((co) => !banned.has(co.awbwId));
  // Every seat's bans leave one CO standing, which creating the match and
  // every later ban edit enforce, so this is never an empty roster.
  const pool = allowed.length > 0 ? allowed : coRoster;
  let hash = 2166136261;
  for (const character of `${matchId}:${slotIndex}`) {
    hash = Math.imul(hash ^ character.charCodeAt(0), 16777619) >>> 0;
  }
  return pool[hash % pool.length]!.awbwId;
}

export async function createMatch(
  input: MatchCreateRequest,
  creator: MatchViewer,
): Promise<MatchResult<MatchCreateResponse>> {
  const creatorExists = await db
    .select({ id: user.id })
    .from(user)
    .where(eq(user.id, creator.id))
    .get();
  if (!creatorExists) {
    return err("notAuthenticated", "your account is not available; sign in again", 401);
  }

  // The map must already be in the catalog. A player puts one there by
  // importing it, which is a separate step with its own report of what went
  // wrong, so a match never waits on a fetch to another site.
  const mapRef = input.map;
  const catalogEntry = await findCatalogEntry(mapRef);
  if (!catalogEntry) {
    return err("invalidMap", "the selected map is not in the catalog", 400);
  }
  // A hidden map keeps the matches already played on it, and gets no more.
  if (catalogEntry.hiddenAt !== null) {
    return err("invalidMap", "a moderator took the selected map out of the catalog", 400);
  }

  try {
    const mapDocument = await loadMapRevision(mapRef);
    const maxPlayers = mapDocument.metadata.player_count;

    // An editor draft can be saved before it seats two armies.
    if (!Number.isSafeInteger(maxPlayers) || maxPlayers < 2) {
      return err("invalidMap", "selected map has an invalid player count", 400);
    }
    if (mapUndefeatableFactionCodes(mapDocument).length > 0) {
      return err("invalidMap", "an army on this map has no HQ, Lab or unit to lose", 400);
    }

    const aiSeats = input.aiSeats;
    if (aiSeats.some((seat) => seat.slotIndex >= maxPlayers)) {
      return err("invalidSlot", "a seat is outside the map's player count", 400);
    }
    // A lobby of opponents is a match nobody is in. The host has to take a
    // seat, and leaving one free is what lets them.
    if (aiSeats.length >= maxPlayers) {
      return err("invalidSlot", "leave a seat for yourself", 400);
    }

    const teams = input.settings.teams ?? [];
    const teamsError = teamsProblem(teams, maxPlayers);
    if (teamsError) {
      return err("participantInvalid", teamsError, 400);
    }
    if ((input.settings.labUnits?.length ?? 0) > 0 && labTiles(mapDocument.terrain).length === 0) {
      return err("participantInvalid", "this map has no Lab, so it can have no Lab units", 400);
    }
    if ((input.settings.seatBannedCoIds?.length ?? 0) > maxPlayers) {
      return err("invalidSlot", "a seat's bans are outside the map's player count", 400);
    }
    const bans = canonicalBans(input.settings, maxPlayers);
    const settings: MatchSettings = {
      ...input.settings,
      bannedCoIds: bans.bannedCoIds,
      seatBannedCoIds: bans.seatBannedCoIds,
      teams: teams.length > 0 ? teams : undefined,
    };
    for (let slotIndex = 0; slotIndex < maxPlayers; slotIndex += 1) {
      if (!leavesACo(seatBans(settings, slotIndex))) {
        return err("participantInvalid", "every seat has to keep a CO to choose", 400);
      }
    }

    const seatFactions = mapSlotFactionIds(mapDocument);
    // A CPU seat plays the army the host's roster gave it, or else the map's.
    const aiArmies = aiSeats.map((seat) => seat.factionId ?? seatFactions[seat.slotIndex] ?? 0);
    if (aiArmies.some((factionId) => getFactionById(factionId) === null)) {
      return err("participantInvalid", "a seat's army is not one of the game's armies", 400);
    }
    // Holdings are handed out by army at setup, so a shared army would give
    // one seat everything and the other nothing.
    if (new Set(aiArmies).size !== aiArmies.length) {
      return err("participantInvalid", "two seats cannot share an army", 400);
    }

    for (let attempt = 0; attempt < 3; attempt += 1) {
      const matchId = generateMatchId();
      const joinSlug = input.isPrivate ? generateOpaqueToken(18) : null;
      const now = new Date();

      const matchInsert = db.insert(matches).values({
        id: matchId,
        name: input.name,
        phase: PUBLIC_MATCH_PHASE,
        creatorUserId: creator.id,
        mapId: mapRef.mapId,
        mapRevision: mapRef.revision,
        maxPlayers,
        isPrivate: input.isPrivate,
        joinSlug,
        settings,
        createdAt: now,
        updatedAt: now,
      });

      // Ready with a CO already chosen: nobody is going to ready these seats
      // up, and a lobby that cannot reach every seat ready never starts.
      const seatInserts = insertRuns(
        aiSeats.map((seat, index) => ({
          matchId,
          userId: null,
          aiProfileId: seat.profileId,
          slotIndex: seat.slotIndex,
          factionId: aiArmies[index]!,
          coId: chooseAiCo(seatBans(settings, seat.slotIndex), matchId, seat.slotIndex),
          ready: true,
          joinedAt: now,
          updatedAt: now,
        })),
      ).map((run) => db.insert(matchParticipants).values(run));

      // The lobby is taken back when it is one more than its host may hold
      // open. Counting after the write, in the same batch, is what makes the
      // cap hold: D1 runs a batch as one transaction, so of two lobbies opened
      // at once the second one counts the first. The seats go with it.
      //
      // The unary plus keeps SQLite off the browse index, which leads with
      // the phase and would read every open lobby on the site; the creator
      // index reads only this host's matches.
      const overQuota = db.delete(matches).where(
        and(
          eq(matches.id, matchId),
          eq(matches.creatorUserId, creator.id),
          eq(matches.phase, PUBLIC_MATCH_PHASE),
          sql`(
              SELECT count(*) FROM matches quota_lobby
              WHERE quota_lobby.creatorUserId = ${creator.id}
                AND +quota_lobby.phase = ${PUBLIC_MATCH_PHASE}
                AND quota_lobby.createdAt > ${sql.param(
                  new Date(now.getTime() - LOBBY_QUOTA.windowMs),
                  matches.createdAt,
                )}
            ) > ${LOBBY_QUOTA.open}`,
        ),
      );

      // A moderator can hide the map while this request loads it, after the
      // check above. Asked again in the batch, the lobby is taken back with
      // its seats if the map is hidden by the time it lands.
      const onHiddenMap = db.delete(matches).where(
        and(
          eq(matches.id, matchId),
          exists(
            db
              .select({ id: maps.id })
              .from(maps)
              .where(and(eq(maps.id, mapRef.mapId), isNotNull(maps.hiddenAt))),
          ),
        ),
      );

      // The match and its seats land together. A seat write that failed on its
      // own would leave a lobby short of the opponents it was created with.
      const results = await db.batch([matchInsert, ...seatInserts, overQuota, onHiddenMap]);

      // D1 counts the seats a delete takes with it, so any change at all is
      // the lobby taken back.
      if (results[results.length - 2]!.meta.changes > 0) {
        return err("lobbyLimit", LOBBY_QUOTA_REFUSAL, 409);
      }
      if (results[results.length - 1]!.meta.changes > 0) {
        return err("invalidMap", "a moderator took the selected map out of the catalog", 400);
      }
      if (results[0].meta.changes === 1) {
        return ok({ matchId, joinSlug });
      }
    }

    return err("matchCreateFailed", "failed to allocate a unique match id", 500);
  } catch (error) {
    return err(
      "matchCreateFailed",
      error instanceof Error ? error.message : "failed to create match",
      502,
    );
  }
}

export async function getMatchSnapshot(
  matchId: string,
  viewerUserId: string | null,
  joinSlug: string | null,
  viewer: Actor | null = null,
): Promise<MatchResult<MatchSnapshot>> {
  const finalized = await finalizeStartingMatchIfNeeded(matchId);
  if (!finalized.ok) {
    return finalized;
  }

  const snapshot = await loadMatchSnapshot(matchId);
  if (!snapshot.ok) {
    return snapshot;
  }

  if (!canViewMatch(snapshot.value, viewerUserId, joinSlug, viewer)) {
    return err("matchNotFound", "match not found", 404);
  }

  return ok(applyViewerVisibility(snapshot.value, viewerUserId));
}

/**
 * A match as its page reads it, which is what `getMatchFn` answers.
 *
 * Only the missing match is told apart, in the words its route turns into a
 * 404. Anything else keeps its own status: a refusal reaches the page, and a
 * failure, such as a map the match cannot be set up from, stays a 500. A
 * closed lobby comes back without its name.
 */
export async function readMatchPage(
  matchId: string,
  viewerUserId: string | null,
  joinSlug: string | null,
  viewer: Actor | null,
): Promise<MatchSnapshot> {
  const result = await getMatchSnapshot(matchId, viewerUserId, joinSlug, viewer);
  if (!result.ok) {
    throw result.error.code === "matchNotFound"
      ? new UserFacingError(MATCH_NOT_FOUND)
      : resultError(result.error);
  }
  return maskClosedLobby(result.value, viewer);
}

/**
 * Only what decides who may read a match, for a request that serves something
 * of it other than the snapshot: its archive. Null when there is no match.
 */
export async function getMatchReadAccess(matchId: string): Promise<MatchReadAccess | null> {
  const [row, participants] = await Promise.all([
    db
      .select({
        isPrivate: matches.isPrivate,
        phase: matches.phase,
        pool: matches.pool,
        creatorUserId: matches.creatorUserId,
        joinSlug: matches.joinSlug,
      })
      .from(matches)
      .where(eq(matches.id, matchId))
      .get(),
    db
      .select({ userId: matchParticipants.userId })
      .from(matchParticipants)
      .where(eq(matchParticipants.matchId, matchId))
      .all(),
  ]);
  if (!row) {
    return null;
  }

  return { ...row, pool: row.pool ?? null, joinSlug: row.joinSlug ?? null, participants };
}

export interface VoidMatchInput {
  matchId: string;
  /** What the players are told. Kept on the match. */
  publicReason: string;
  /** Why the moderator acted. Kept in the log and never shown to them. */
  reason: string;
  actor: Actor;
}

/**
 * Whether the write lost the race to void a match that another call voided.
 *
 * SQLite names the table and the column it refused, which keeps this from
 * reading a different broken key as a second void.
 */
function isDuplicateVoid(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /UNIQUE constraint failed: match_voids\.matchId/i.test(message);
}

/**
 * Whether a seat's write lost the race for an army to another seat.
 *
 * Drizzle wraps what a single statement throws, so the message SQLite wrote
 * is on the cause.
 */
function isArmyTaken(error: unknown): boolean {
  const cause = error instanceof Error ? error.cause : null;
  return (
    cause instanceof Error &&
    /UNIQUE constraint failed: match_participants\.matchId, match_participants\.factionId/i.test(
      cause.message,
    )
  );
}

/**
 * Mark a match as not counting, without changing the result it recorded.
 *
 * The seats keep the outcome they earned, because a void is a statement
 * about the match and not a rewrite of what happened in it. What a void
 * changes is whether the rating reads the result, which `isRatedResult`
 * decides.
 *
 * The state and its record are written in one batch, so the log cannot end
 * up missing an act that landed.
 *
 * `match_voids` holds one row for each match, so a second void that comes in
 * while the first is still in flight breaks on the key rather than writing a
 * second record. The read before the write is there for the message it gives
 * and not for the rule, which the key holds.
 */
export async function voidMatch(input: VoidMatchInput): Promise<MatchResult<{ voidedAt: string }>> {
  const row = await db
    .select({ startedAt: matches.startedAt, phase: matches.phase, pool: matches.pool })
    .from(matches)
    .where(eq(matches.id, input.matchId))
    .get();
  if (!row) {
    return err("matchNotFound", "match not found", 404);
  }
  if (row.startedAt === null) {
    return err("matchNotVoidable", "a match that never started cannot be voided", 409);
  }

  const existing = await db
    .select({ matchId: matchVoids.matchId })
    .from(matchVoids)
    .where(eq(matchVoids.matchId, input.matchId))
    .get();
  if (existing) {
    return err("matchAlreadyVoided", "this match is already voided", 409);
  }

  // Stop the match before writing the void. In the other order, a match that
  // failed to stop would play on, and could not be voided again.
  const isLive = row.phase === ACTIVE_MATCH_PHASE;
  if (isLive) {
    await getMatchStub(input.matchId).stopVoided();
  }

  const now = new Date();
  try {
    await db.batch([
      db.insert(matchVoids).values({
        matchId: input.matchId,
        publicReason: input.publicReason,
        voidedAt: now,
      }),
      db
        .update(matches)
        .set({
          phase: "completed",
          completedAt: now,
          updatedAt: now,
          activeSlotIndex: null,
          turnDeadlineAt: null,
        })
        .where(and(eq(matches.id, input.matchId), eq(matches.phase, ACTIVE_MATCH_PHASE))),
      db.insert(moderationActions).values(
        moderationEntry({
          actor: input.actor,
          action: "match.void",
          subjectType: "match",
          subjectId: input.matchId,
          reason: input.reason,
          details: { publicReason: input.publicReason },
          now,
        }),
      ),
    ]);
  } catch (error) {
    if (isDuplicateVoid(error)) {
      return err("matchAlreadyVoided", "this match is already voided", 409);
    }
    throw error;
  }

  // Its players' ranked places are free, and a stopped match never wakes the
  // matchmaker itself.
  if (isLive && row.pool !== null) {
    await getMatchmakerStub(env.MATCHMAKERS, row.pool)
      .kick(row.pool)
      .catch((error: unknown) => {
        logFailure("matchmaking.wake_failed", { matchId: input.matchId }, error);
      });
  }

  return ok({ voidedAt: now.toISOString() });
}

export interface CloseLobbyInput {
  matchId: string;
  /** Why the moderator acted. Kept in the log and never shown to the players. */
  reason: string;
  actor: Actor;
}

/**
 * What `closeLobbyFn` throws for a lobby it did not close.
 *
 * A refusal goes back as a Response, as the other moderation acts' do, so
 * the console reads its status: a 404 or 409 says the lobby was already
 * gone or past open, which the console reads as already done. A 5xx is the
 * server's own failure, kept off the page.
 */
export function closeLobbyRefusal(error: MatchFailure["error"]): Response | Error {
  return error.httpStatus < 500
    ? new Response(error.message, { status: error.httpStatus })
    : resultError(error);
}

/**
 * Close an open lobby: it leaves the public list and nobody can join, ready
 * or start it.
 *
 * Closing is the moderator's answer to a lobby whose name should not be on a
 * public page. It cancels rather than deletes, so the seats and the record
 * stay, and the lobby's page says it was closed.
 *
 * The record and the change are one batch, and both turn on the lobby still
 * being open, so a lobby that fills and starts while the moderator is typing
 * is neither closed nor logged as closed.
 */
export async function closeLobby(
  input: CloseLobbyInput,
): Promise<MatchResult<{ closedAt: string }>> {
  // The role is asked here as well as in the server function, so a caller
  // that reaches this without the middleware is refused all the same.
  if (!input.actor.can({ match: ["void"] })) {
    return err("forbidden", "only a moderator closes a lobby", 403);
  }

  const row = await db
    .select({ phase: matches.phase })
    .from(matches)
    .where(eq(matches.id, input.matchId))
    .get();
  if (!row) {
    return err("matchNotFound", "match not found", 404);
  }
  if (row.phase !== PUBLIC_MATCH_PHASE) {
    return err("matchNotLobby", "only an open lobby can be closed", 409);
  }

  const now = new Date();
  const seconds = Math.floor(now.getTime() / 1000);
  const entry = moderationEntry({
    actor: input.actor,
    action: "match.close",
    subjectType: "match",
    subjectId: input.matchId,
    reason: input.reason,
    now,
  });
  const [, closed] = await env.DB.batch([
    env.DB.prepare(`
      INSERT INTO moderation_actions
        (id, actorUserId, action, subjectType, subjectId, reason, details, createdAt)
      SELECT ?, ?, ?, ?, ?, ?, NULL, ?
      WHERE EXISTS (SELECT 1 FROM matches WHERE id = ? AND phase = ?)
    `).bind(
      entry.id,
      entry.actorUserId,
      entry.action,
      entry.subjectType,
      entry.subjectId,
      entry.reason,
      seconds,
      input.matchId,
      PUBLIC_MATCH_PHASE,
    ),
    env.DB.prepare(`
      UPDATE matches
      SET phase = 'cancelled', completedAt = ?, updatedAt = ?
      WHERE id = ? AND phase = ?
    `).bind(seconds, seconds, input.matchId, PUBLIC_MATCH_PHASE),
  ]);
  if (closed?.meta.changes !== 1) {
    return err("matchNotLobby", "only an open lobby can be closed", 409);
  }

  return ok({ closedAt: now.toISOString() });
}

export async function listMatches(
  input: MatchBrowseRequest,
): Promise<MatchResult<MatchBrowseResponse>> {
  const cursor = decodeMatchBrowseCursor(input.cursor);
  const rows = await queryBrowseRows(cursor);
  const hasNextPage = rows.length > MATCH_BROWSE_PAGE_SIZE;
  const visibleRows = hasNextPage ? rows.slice(0, MATCH_BROWSE_PAGE_SIZE) : rows;
  const participantRows = await queryBrowseParticipantRows(rows.map((row) => row.matchId));
  const creatorByMatchId = new Map(rows.map((row) => [row.matchId, row.creatorUserId]));
  const seatsByMatchId = new Map<string, MatchBrowseSeat[]>();

  for (const participant of participantRows) {
    const seat: MatchBrowseSeat = {
      slotIndex: participant.slotIndex,
      factionId: participant.factionId,
      userId: participant.userId,
      userName: seatDisplayName(participant.userName, participant.aiProfileId),
      isHost:
        participant.userId !== null &&
        participant.userId === creatorByMatchId.get(participant.matchId),
    };
    const current = seatsByMatchId.get(participant.matchId);
    if (current) {
      current.push(seat);
    } else {
      seatsByMatchId.set(participant.matchId, [seat]);
    }
  }
  const browseMatches: MatchBrowseSummary[] = [];

  for (const row of visibleRows) {
    const settings = parseMatchSettingsValue(row.settings);
    if (!settings.ok) {
      return settings;
    }
    browseMatches.push(
      toMatchBrowseSummary(row, settings.value, seatsByMatchId.get(row.matchId) ?? []),
    );
  }

  const lastVisibleRow = visibleRows[visibleRows.length - 1] ?? null;

  return ok({
    matches: browseMatches,
    pageSize: MATCH_BROWSE_PAGE_SIZE,
    hasNextPage,
    nextCursor:
      hasNextPage && lastVisibleRow
        ? encodeMatchBrowseCursor({
            createdAt: lastVisibleRow.createdAt.toISOString(),
            matchId: lastVisibleRow.matchId,
          })
        : null,
  });
}

export async function listMyMatches(viewerUserId: string): Promise<MatchResult<MyMatchesResponse>> {
  const rows = await queryMyMatchRows(viewerUserId);
  const myMatches: MyMatchSummary[] = [];

  for (const groupedRows of groupMyMatchRows(rows)) {
    const settings = parseMatchSettingsValue(groupedRows[0]!.settings);
    if (!settings.ok) {
      return settings;
    }
    myMatches.push(toMyMatchSummary(groupedRows, settings.value));
  }

  const hasPlayed = myMatches.length > 0 || (await viewerHasPlayed(viewerUserId));
  return ok({ matches: myMatches, hasPlayed });
}

/** Whether the viewer holds a seat in any match but a canceled one, which nobody played. */
async function viewerHasPlayed(viewerUserId: string): Promise<boolean> {
  const row = await db
    .select({ matchId: matchParticipants.matchId })
    .from(matchParticipants)
    .innerJoin(matches, eq(matches.id, matchParticipants.matchId))
    .where(and(eq(matchParticipants.userId, viewerUserId), ne(matches.phase, "cancelled")))
    .limit(1)
    .get();
  return row !== undefined;
}

/**
 * How many of the viewer's matches are waiting on them.
 *
 * The count is read from the seats rather than from the matches, so it rides
 * `match_participants_user_match_idx` and reads only the rows the viewer
 * holds. A hotseat match the viewer holds two seats in is one match waiting on
 * them and is counted once, which is what `countDistinct` is here for.
 */
export async function countMatchesAwaitingViewer(
  viewerUserId: string,
): Promise<MatchResult<MatchesAwaitingResponse>> {
  try {
    const row = await db
      .select({ awaiting: countDistinct(matches.id) })
      .from(matchParticipants)
      .innerJoin(matches, eq(matches.id, matchParticipants.matchId))
      .where(
        and(
          eq(matchParticipants.userId, viewerUserId),
          or(
            // The seat is on the move.
            and(
              eq(matches.phase, ACTIVE_MATCH_PHASE),
              eq(matches.activeSlotIndex, matchParticipants.slotIndex),
            ),
            // A ranked pairing the seat has not confirmed.
            and(eq(matches.phase, PENDING_MATCH_PHASE), eq(matchParticipants.ready, false)),
            // A lobby the seat has not finished setting up.
            and(
              eq(matches.phase, PUBLIC_MATCH_PHASE),
              or(eq(matchParticipants.ready, false), isNull(matchParticipants.coId)),
            ),
          ),
        ),
      )
      .get();

    return ok({ awaiting: Number(row?.awaiting ?? 0) });
  } catch (error) {
    return err(
      "matchQueryFailed",
      error instanceof Error ? error.message : "failed to count waiting matches",
      502,
    );
  }
}

/**
 * Whether someone outside a match may find it listed. Only an invite-only
 * match is private: a ranked match is stored private so that no one can take
 * a seat in it, not to hide it.
 */
export function listedToVisitors() {
  return or(eq(matches.isPrivate, false), isNotNull(matches.pool));
}

/**
 * A player's finished matches, newest first.
 *
 * Two queries rather than one: the page is a count of matches, not of seats,
 * so the ids are picked first and every seat of those matches is read second.
 * An invite-only match is listed only to its own players (`includePrivate`).
 */
export async function listCompletedMatches(
  playerUserId: string,
  input: MatchHistoryRequest,
  { includePrivate }: { includePrivate: boolean },
): Promise<MatchResult<MatchHistoryResponse>> {
  const cursor = decodeMatchHistoryCursor(input.cursor);
  const cursorCompletedAt = cursor ? new Date(cursor.completedAt) : null;
  const cursorPredicate =
    cursor && cursorCompletedAt && !Number.isNaN(cursorCompletedAt.getTime())
      ? or(
          lt(matches.completedAt, cursorCompletedAt),
          and(eq(matches.completedAt, cursorCompletedAt), lt(matches.id, cursor.matchId)),
        )
      : undefined;
  const recent = await db
    .select({ matchId: matches.id, completedAt: matches.completedAt })
    .from(matches)
    .innerJoin(
      matchParticipants,
      and(eq(matchParticipants.matchId, matches.id), eq(matchParticipants.userId, playerUserId)),
    )
    .where(
      and(
        eq(matches.phase, COMPLETED_MATCH_PHASE),
        isNotNull(matches.completedAt),
        includePrivate ? undefined : listedToVisitors(),
        cursorPredicate,
      ),
    )
    .groupBy(matches.id)
    .orderBy(desc(matches.completedAt), desc(matches.id))
    .limit(MATCH_HISTORY_PAGE_SIZE + 1)
    .all();

  const hasNextPage = recent.length > MATCH_HISTORY_PAGE_SIZE;
  const visibleRows = hasNextPage ? recent.slice(0, MATCH_HISTORY_PAGE_SIZE) : recent;
  const matchIds = visibleRows.map((row) => row.matchId);
  if (matchIds.length === 0) {
    return ok({
      matches: [],
      pageSize: MATCH_HISTORY_PAGE_SIZE,
      hasNextPage: false,
      nextCursor: null,
    });
  }

  const [rows, storedReplays] = await Promise.all([
    queryMatchHistoryRows(matchIds),
    matchReplaysExist(env.CONTENT, matchIds),
  ]);

  const rowsByMatchId = new Map<string, MatchHistoryRow[]>();
  for (const row of rows) {
    const current = rowsByMatchId.get(row.matchId);
    if (current) current.push(row);
    else rowsByMatchId.set(row.matchId, [row]);
  }

  const history: MatchHistoryEntry[] = [];
  for (const matchId of matchIds) {
    const matchRows = rowsByMatchId.get(matchId);
    if (!matchRows) continue;

    const settings = parseMatchSettingsValue(matchRows[0]!.settings);
    if (!settings.ok) {
      return settings;
    }

    history.push(
      toMatchHistoryEntry(matchRows, settings.value, playerUserId, storedReplays.has(matchId)),
    );
  }

  const lastVisibleRow = visibleRows[visibleRows.length - 1] ?? null;
  return ok({
    matches: history,
    pageSize: MATCH_HISTORY_PAGE_SIZE,
    hasNextPage,
    nextCursor:
      hasNextPage && lastVisibleRow
        ? encodeMatchHistoryCursor({
            completedAt: lastVisibleRow.completedAt!.toISOString(),
            matchId: lastVisibleRow.matchId,
          })
        : null,
  });
}

/**
 * Change a lobby seat, then answer with the match as the viewer reads it.
 *
 * `readActor` is asked only when the lobby is closed by the time the answer is
 * read, to keep its name for staff. Left out, the name is masked.
 */
export async function mutateMatch(
  matchId: string,
  viewer: MatchViewer,
  action: MatchMutationRequest,
  readActor: () => Promise<Actor | null> = async () => null,
): Promise<MatchResult<MatchMutationResponse>> {
  const finalized = await finalizeStartingMatchIfNeeded(matchId);
  if (!finalized.ok) {
    return finalized;
  }

  switch (action.action) {
    case "join": {
      const joinResult = await insertParticipant(
        matchId,
        viewer,
        action.slotIndex,
        action.factionId,
        action.joinSlug ?? null,
      );
      if (!joinResult.ok) {
        return joinResult;
      }
      break;
    }
    case "leave": {
      const leaveResult = await removeParticipant(matchId, viewer.id, action.slotIndex);
      if (!leaveResult.ok) {
        return leaveResult;
      }
      break;
    }
    case "updateParticipant": {
      const updateResult = await updateParticipant(matchId, viewer.id, action.slotIndex, action);
      if (!updateResult.ok) {
        return updateResult;
      }
      break;
    }
    case "close": {
      const closeResult = await closeOwnLobby(matchId, viewer.id);
      if (!closeResult.ok) {
        return closeResult;
      }
      break;
    }
    case "setTeam": {
      const teamResult = await setSeatTeam(matchId, viewer.id, action.slotIndex, action.team);
      if (!teamResult.ok) {
        return teamResult;
      }
      break;
    }
    case "setSeatBans": {
      const bansResult = await setSeatBans(matchId, viewer.id, action.slotIndex, action.coIds);
      if (!bansResult.ok) {
        return bansResult;
      }
      break;
    }
  }

  const startResult = await tryStartMatch(matchId);
  if (!startResult.ok) {
    return startResult;
  }

  const snapshot = await getMatchSnapshot(matchId, viewer.id, mutationJoinSlug(action));
  if (!snapshot.ok) {
    return snapshot;
  }

  return ok({ match: await maskClosedLobbyFor(snapshot.value, readActor) });
}

async function insertParticipant(
  matchId: string,
  viewer: MatchViewer,
  slotIndex: number,
  factionId: number,
  joinSlug: string | null,
): Promise<MatchResult<void>> {
  const now = new Date();
  const result = await db
    .insert(matchParticipants)
    .select(
      db
        .select({
          matchId: matches.id,
          userId: sql<string>`${viewer.id}`.as("userId"),
          // A person's seat holds no opponent. Named rather than left out:
          // an insert built from a select fills the table's columns in
          // declaration order, so every one of them has to be here.
          aiProfileId: sql<null>`NULL`.as("aiProfileId"),
          slotIndex: sql<number>`${slotIndex}`.as("slotIndex"),
          factionId: sql<number>`${factionId}`.as("factionId"),
          coId: sql<null>`NULL`.as("coId"),
          ready: sql<boolean>`0`.as("ready"),
          joinedAt: sql<Date>`${sql.param(now, matchParticipants.joinedAt)}`.as("joinedAt"),
          updatedAt: sql<Date>`${sql.param(now, matchParticipants.updatedAt)}`.as("updatedAt"),
        })
        .from(matches)
        .where(
          and(
            eq(matches.id, matchId),
            eq(matches.phase, PUBLIC_MATCH_PHASE),
            sql`${slotIndex} >= 0`,
            sql`${slotIndex} < ${matches.maxPlayers}`,
            or(eq(matches.isPrivate, false), sql`${matches.joinSlug} = ${joinSlug}`),
            sql`(
              COALESCE(json_extract(${matches.settings}, '$.hotseatEnabled'), 0) = 1
              OR NOT EXISTS (
                SELECT 1 FROM match_participants owned
                WHERE owned.matchId = ${matches.id}
                  AND owned.userId = ${viewer.id}
              )
            )`,
          ),
        ),
    )
    .onConflictDoNothing()
    .run();

  if (result.meta.changes === 1) {
    return ok(undefined);
  }

  const diagnostics = await diagnoseJoinFailure(matchId, viewer.id, slotIndex, factionId, joinSlug);
  return joinFailureFromDiagnostics(diagnostics);
}

/**
 * Give up a seat. The last person to leave closes the lobby, since nobody is
 * left in it to play and it would still be listed and count against its host.
 */
async function removeParticipant(
  matchId: string,
  userId: string,
  slotIndex: number,
): Promise<MatchResult<void>> {
  const [left] = await db.batch([
    db.delete(matchParticipants).where(
      and(
        eq(matchParticipants.matchId, matchId),
        eq(matchParticipants.userId, userId),
        eq(matchParticipants.slotIndex, slotIndex),
        exists(
          db
            .select({ _: sql`1` })
            .from(matches)
            .where(and(eq(matches.id, matchId), eq(matches.phase, PUBLIC_MATCH_PHASE))),
        ),
      ),
    ),
    db
      .update(matches)
      .set(cancelled())
      .where(
        and(
          eq(matches.id, matchId),
          eq(matches.phase, PUBLIC_MATCH_PHASE),
          // Only when the delete above gave up a seat: a new lobby is empty
          // until its host sits down, and is not a stranger's to close.
          sql`changes() = 1`,
          notExists(
            db
              .select({ _: sql`1` })
              .from(matchParticipants)
              .where(
                and(eq(matchParticipants.matchId, matchId), isNotNull(matchParticipants.userId)),
              ),
          ),
        ),
      ),
  ]);

  return left.meta.changes === 1
    ? ok(undefined)
    : err("notParticipant", "you are not currently in this match lobby", 409);
}

/** Close a lobby for the host who opened it, whoever else is seated. */
async function closeOwnLobby(matchId: string, userId: string): Promise<MatchResult<void>> {
  const lobby = await loadHostLobby(matchId, userId);
  if (!lobby.ok) {
    return lobby;
  }
  const result = await db
    .update(matches)
    .set(cancelled())
    .where(and(eq(matches.id, matchId), eq(matches.phase, PUBLIC_MATCH_PHASE)))
    .run();
  return result.meta.changes === 1
    ? ok(undefined)
    : err("matchNotLobby", "match is no longer in lobby", 409);
}

/** What a lobby that will not be played is set to. */
function cancelled() {
  const now = new Date();
  return { phase: "cancelled", completedAt: now, updatedAt: now } as const;
}

/**
 * Cancel a banned user's lobbies and give up their seats in others'. The ban
 * is logged, not each lobby. Matches under way are left to run out on the clock.
 */
export async function closeLobbiesOf(userId: string, now = new Date()): Promise<void> {
  const seconds = Math.floor(now.getTime() / 1000);
  await env.DB.batch([
    env.DB.prepare(`
      DELETE FROM match_participants
      WHERE userId = ?
        AND matchId IN (SELECT id FROM matches WHERE phase = ? AND creatorUserId <> ?)
    `).bind(userId, PUBLIC_MATCH_PHASE, userId),
    env.DB.prepare(`
      UPDATE matches
      SET phase = 'cancelled', completedAt = ?, updatedAt = ?
      WHERE creatorUserId = ? AND phase = ?
    `).bind(seconds, seconds, userId, PUBLIC_MATCH_PHASE),
  ]);
}

async function updateParticipant(
  matchId: string,
  userId: string,
  slotIndex: number,
  action: Extract<MatchMutationRequest, { action: "updateParticipant" }>,
): Promise<MatchResult<void>> {
  const snapshot = await loadMatchSnapshot(matchId);
  if (!snapshot.ok) {
    return snapshot;
  }

  const match = snapshot.value;
  if (match.phase !== PUBLIC_MATCH_PHASE) {
    return err("matchNotLobby", "match is no longer in lobby", 409);
  }

  const participant = match.participants.find(
    (entry) => entry.userId === userId && entry.slotIndex === slotIndex,
  );
  if (!participant) {
    return err("notParticipant", "you are not currently in this match lobby", 409);
  }

  const nextFactionId = action.factionId ?? participant.factionId;
  const nextCoId = "coId" in action ? (action.coId ?? null) : participant.coId;

  let nextReady = action.ready ?? participant.ready;
  if (
    ("factionId" in action && action.factionId !== participant.factionId) ||
    ("coId" in action && action.coId !== participant.coId)
  ) {
    nextReady = false;
  }

  // Read for the usual refusal. A seat that takes the army after this read is
  // caught by the key on the seats' armies when the write lands.
  const armyTaken = err("participantInvalid", "another seat already has that army", 409);
  if (
    match.participants.some(
      (entry) => entry.slotIndex !== slotIndex && entry.factionId === nextFactionId,
    )
  ) {
    return armyTaken;
  }

  if (nextCoId !== null && seatBans(match.settings, slotIndex).has(nextCoId)) {
    return err("participantInvalid", `${coDisplayName(nextCoId)} is banned in this match`, 409);
  }

  if (nextReady && nextCoId === null) {
    return err("participantInvalid", "select a CO before readying up", 409);
  }

  let result;
  try {
    result = await db
      .update(matchParticipants)
      .set({
        factionId: nextFactionId,
        coId: nextCoId,
        ready: nextReady,
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(matchParticipants.matchId, matchId),
          eq(matchParticipants.userId, userId),
          eq(matchParticipants.slotIndex, slotIndex),
          whileLobby(matchId),
        ),
      )
      .run();
  } catch (error) {
    if (isArmyTaken(error)) {
      return armyTaken;
    }
    throw error;
  }

  if (result.meta.changes === 1) {
    return ok(undefined);
  }

  return err("notParticipant", "you are not currently in this match lobby", 409);
}

/** The lobby, for a change only its host may make. */
async function loadHostLobby(matchId: string, userId: string): Promise<MatchResult<MatchSnapshot>> {
  const snapshot = await loadMatchSnapshot(matchId);
  if (!snapshot.ok) {
    return snapshot;
  }
  if (snapshot.value.phase !== PUBLIC_MATCH_PHASE) {
    return err("matchNotLobby", "match is no longer in lobby", 409);
  }
  if (snapshot.value.creatorUserId !== userId) {
    return err("notHost", "only the match's host can change this", 403);
  }
  return snapshot;
}

/** Matches the lobby while it is still one, so a write never lands on a started match. */
function whileLobby(matchId: string) {
  return exists(
    db
      .select({ _: sql`1` })
      .from(matches)
      .where(and(eq(matches.id, matchId), eq(matches.phase, PUBLIC_MATCH_PHASE))),
  );
}

/**
 * Move a seat to another side.
 *
 * Every player readied for the sides they saw, so each of them readies again.
 * A CPU has nothing to reconsider and stays ready. Bans and picks stay with
 * the seat.
 */
async function setSeatTeam(
  matchId: string,
  userId: string,
  slotIndex: number,
  team: number,
): Promise<MatchResult<void>> {
  const lobby = await loadHostLobby(matchId, userId);
  if (!lobby.ok) {
    return lobby;
  }
  const match = lobby.value;
  const teams = match.settings.teams ?? [];
  if (teams.length === 0) {
    return err("participantInvalid", "a free-for-all has no teams", 409);
  }
  const nextTeams = moveSeat(teams, slotIndex, team);
  if (nextTeams === null) {
    return err("participantInvalid", "that seat cannot join that team", 409);
  }
  if (nextTeams.every((entry, index) => entry === teams[index])) {
    return ok(undefined);
  }

  const now = new Date();
  const [settingsWrite] = await db.batch([
    db
      .update(matches)
      .set({ settings: { ...match.settings, teams: nextTeams }, updatedAt: now })
      .where(and(eq(matches.id, matchId), eq(matches.phase, PUBLIC_MATCH_PHASE))),
    db
      .update(matchParticipants)
      .set({ ready: false, updatedAt: now })
      .where(
        and(
          eq(matchParticipants.matchId, matchId),
          isNotNull(matchParticipants.userId),
          whileLobby(matchId),
        ),
      ),
  ]);
  if (settingsWrite.meta.changes === 0) {
    return err("matchNotLobby", "match is no longer in lobby", 409);
  }
  return ok(undefined);
}

/**
 * Set an open or CPU seat's own bans.
 *
 * A seat a person holds keeps the bans they joined under, and All is fixed
 * once the lobby opens, so no player's list ever changes under them. A CPU
 * whose CO is now banned picks again and stays ready.
 */
async function setSeatBans(
  matchId: string,
  userId: string,
  slotIndex: number,
  coIds: readonly number[],
): Promise<MatchResult<void>> {
  const lobby = await loadHostLobby(matchId, userId);
  if (!lobby.ok) {
    return lobby;
  }
  const match = lobby.value;
  if (slotIndex >= match.maxPlayers) {
    return err("invalidSlot", "selected slot is outside the map's player count", 409);
  }
  const seat = match.participants.find((entry) => entry.slotIndex === slotIndex) ?? null;
  if (seat?.userId) {
    return err("participantInvalid", "a player's bans cannot change once they hold the seat", 409);
  }

  const { seats } = banDraft(match.settings, match.maxPlayers);
  seats[slotIndex] = ownBans(coIds, match.settings.bannedCoIds);
  const settings: MatchSettings = {
    ...match.settings,
    seatBannedCoIds: seatListsFor(seats, match.maxPlayers),
  };
  const banned = seatBans(settings, slotIndex);
  if (!leavesACo(banned)) {
    return err("participantInvalid", "every seat has to keep a CO to choose", 409);
  }

  const now = new Date();
  const settingsWrite = db
    .update(matches)
    .set({ settings, updatedAt: now })
    .where(
      and(
        eq(matches.id, matchId),
        eq(matches.phase, PUBLIC_MATCH_PHASE),
        // A person may have taken the seat since it was read; their bans
        // are the ones they joined under.
        sql`NOT EXISTS (
          SELECT 1 FROM match_participants held
          WHERE held.matchId = ${matchId}
            AND held.slotIndex = ${slotIndex}
            AND held.userId IS NOT NULL
        )`,
      ),
    );
  let written;
  if (seat?.aiProfileId && seat.coId !== null && banned.has(seat.coId)) {
    [written] = await db.batch([
      settingsWrite,
      db
        .update(matchParticipants)
        .set({ coId: chooseAiCo(banned, matchId, slotIndex), updatedAt: now })
        .where(
          and(
            eq(matchParticipants.matchId, matchId),
            eq(matchParticipants.slotIndex, slotIndex),
            isNull(matchParticipants.userId),
            whileLobby(matchId),
          ),
        ),
    ]);
  } else {
    written = await settingsWrite.run();
  }
  if (written.meta.changes === 0) {
    return err("participantInvalid", "that seat's bans can no longer change", 409);
  }
  return ok(undefined);
}

async function diagnoseJoinFailure(
  matchId: string,
  userId: string,
  slotIndex: number,
  factionId: number,
  joinSlug: string | null,
): Promise<MatchActionDiagnostics> {
  const row = await queryMatchRow(matchId);
  if (!row) {
    return "notFound";
  }
  if (row.phase !== PUBLIC_MATCH_PHASE) {
    return "notLobby";
  }
  if (slotIndex < 0 || slotIndex >= row.maxPlayers) {
    return "invalidSlot";
  }
  if (row.isPrivate && row.joinSlug !== joinSlug) {
    return "privateJoinRequired";
  }

  const settings = parseMatchSettingsValue(row.settings);
  if (!settings.ok || !settings.value.hotseatEnabled) {
    const existingUser = await db
      .select({ value: sql<number>`1` })
      .from(matchParticipants)
      .where(and(eq(matchParticipants.matchId, matchId), eq(matchParticipants.userId, userId)))
      .get();

    if (existingUser) {
      return "hotseatDisabled";
    }
  }

  const armyHolder = await db
    .select({ slotIndex: matchParticipants.slotIndex })
    .from(matchParticipants)
    .where(and(eq(matchParticipants.matchId, matchId), eq(matchParticipants.factionId, factionId)))
    .get();
  if (armyHolder && armyHolder.slotIndex !== slotIndex) {
    return "armyTaken";
  }

  return "slotTaken";
}

function joinFailureFromDiagnostics(diagnostics: MatchActionDiagnostics): MatchResult<void> {
  switch (diagnostics) {
    case "notFound":
      return err("matchNotFound", "match not found", 404);
    case "notLobby":
      return err("matchNotLobby", "match is no longer in lobby", 409);
    case "invalidSlot":
      return err("invalidSlot", "selected slot is outside the map's player count", 409);
    case "privateJoinRequired":
      return err("privateJoinRequired", "private match access was denied", 403);
    case "hotseatDisabled":
      return err("alreadyJoined", "you have already claimed a slot in this lobby", 409);
    case "slotTaken":
      return err("slotTaken", "that lobby slot has already been claimed", 409);
    case "armyTaken":
      return err("armyTaken", "another seat has this seat's army; ask them to switch", 409);
  }
}

async function tryStartMatch(matchId: string): Promise<MatchResult<void>> {
  await db.run(sql`
    UPDATE matches
    SET phase = ${STARTING_MATCH_PHASE},
        updatedAt = ${sql.param(new Date(), matches.updatedAt)}
    WHERE id = ${matchId}
      AND phase = ${PUBLIC_MATCH_PHASE}
      AND (
        SELECT COUNT(*)
        FROM match_participants p
        WHERE p.matchId = matches.id
      ) = maxPlayers
      AND (
        SELECT COUNT(*)
        FROM match_participants p
        WHERE p.matchId = matches.id
          AND p.ready = 1
          AND p.coId IS NOT NULL
      ) = maxPlayers
  `);

  return finalizeStartingMatchIfNeeded(matchId);
}

export async function finalizeStartingMatchIfNeeded(matchId: string): Promise<MatchResult<void>> {
  const row = await queryMatchRow(matchId);
  if (!row) {
    return err("matchNotFound", "match not found", 404);
  }

  if (row.phase !== STARTING_MATCH_PHASE) {
    return ok(undefined);
  }

  const setup = await buildMatchSetup(row);
  if (!setup.ok) {
    return setup;
  }

  const stub = getMatchStub(matchId);
  const initializeResult = (await stub.initializeMatch(
    setup.value,
  )) as MatchResult<MatchCreateResponse>;
  if (!initializeResult.ok) {
    return {
      ok: false,
      error: initializeResult.error,
    };
  }

  await db
    .update(matches)
    .set({
      phase: ACTIVE_MATCH_PHASE,
      startedAt: sql`COALESCE(${matches.startedAt}, ${sql.param(new Date(), matches.startedAt)})`,
      updatedAt: new Date(),
    })
    .where(and(eq(matches.id, matchId), eq(matches.phase, STARTING_MATCH_PHASE)))
    .run();

  return ok(undefined);
}

async function buildMatchSetup(
  row: NonNullable<MatchRow>,
): Promise<MatchResult<UnseededMatchSetup>> {
  const participantRows = await queryParticipantRows(row.id);
  if (participantRows.length !== row.maxPlayers) {
    return err("matchStartBlocked", "match lobby is not full", 409);
  }

  const settings = parseMatchSettingsValue(row.settings);
  if (!settings.ok) {
    return settings;
  }

  for (const participant of participantRows) {
    if (participant.coId === null || !participant.ready) {
      return err("matchStartBlocked", "all players must choose a CO and ready up", 409);
    }
  }

  let map: AwbrnMapDocument;
  try {
    map = await loadMapRevision({ mapId: row.mapId, revision: row.mapRevision });
  } catch (error) {
    return err(
      "matchStartBlocked",
      error instanceof Error ? error.message : "failed to load map data",
      500,
    );
  }

  return ok({
    matchId: row.id,
    mapId: row.mapId,
    revision: row.mapRevision,
    map,
    fogEnabled: settings.value.fogEnabled,
    startingFunds: settings.value.startingFunds,
    unitBans: settings.value.unitBans ?? [],
    labUnits: settings.value.labUnits ?? [],
    creatorUserId: row.creatorUserId,
    pool: row.pool,
    season: row.season,
    clock: settings.value.clock,
    players: participantRows.map((participant) => ({
      userId: participant.userId,
      aiProfileId: participant.aiProfileId,
      factionId: participant.factionId,
      team: settings.value.teams?.[participant.slotIndex] ?? null,
      startingFunds: settings.value.startingFunds,
      coId: participant.coId!,
    })),
  });
}

async function loadMatchSnapshot(matchId: string): Promise<MatchResult<MatchSnapshot>> {
  const row = await queryMatchRow(matchId);
  if (!row) {
    return err("matchNotFound", "match not found", 404);
  }

  const settings = parseMatchSettingsValue(row.settings);
  if (!settings.ok) {
    return settings;
  }

  const [participantRows, voidRow, pairingRow] = await Promise.all([
    queryParticipantRows(matchId),
    db
      .select({ publicReason: matchVoids.publicReason, voidedAt: matchVoids.voidedAt })
      .from(matchVoids)
      .where(eq(matchVoids.matchId, matchId))
      .get(),
    // Only a ranked pairing has a confirmation window, so this row is absent
    // for every match a player made themselves.
    row.phase === "pending"
      ? db
          .select({ deadlineAt: pairings.deadlineAt })
          .from(pairings)
          .where(eq(pairings.matchId, matchId))
          .get()
      : Promise.resolve(undefined),
  ]);
  return ok({
    matchId: row.id,
    name: row.name,
    phase: row.phase,
    creatorUserId: row.creatorUserId,
    creatorName: row.creatorName,
    mapId: row.mapId,
    mapRevision: row.mapRevision,
    maxPlayers: row.maxPlayers,
    isPrivate: row.isPrivate,
    joinSlug: row.joinSlug ?? null,
    settings: settings.value,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    startedAt: row.startedAt === null ? null : row.startedAt.toISOString(),
    completedAt: row.completedAt === null ? null : row.completedAt.toISOString(),
    participants: participantRows.map(toParticipantSnapshot),
    confirmationDeadlineAt: pairingRow?.deadlineAt.toISOString() ?? null,
    pool: row.pool ?? null,
    void: voidRow
      ? { publicReason: voidRow.publicReason, voidedAt: voidRow.voidedAt.toISOString() }
      : null,
  });
}

async function queryMatchRow(matchId: string) {
  return db
    .select({
      id: matches.id,
      name: matches.name,
      phase: matches.phase,
      creatorUserId: matches.creatorUserId,
      creatorName: user.name,
      mapId: matches.mapId,
      mapRevision: matches.mapRevision,
      maxPlayers: matches.maxPlayers,
      isPrivate: matches.isPrivate,
      joinSlug: matches.joinSlug,
      settings: matches.settings,
      createdAt: matches.createdAt,
      updatedAt: matches.updatedAt,
      startedAt: matches.startedAt,
      completedAt: matches.completedAt,
      pool: matches.pool,
      season: matches.season,
    })
    .from(matches)
    .innerJoin(user, eq(user.id, matches.creatorUserId))
    .where(eq(matches.id, matchId))
    .get();
}

async function queryParticipantRows(matchId: string) {
  return (
    db
      .select({
        matchId: matchParticipants.matchId,
        userId: matchParticipants.userId,
        aiProfileId: matchParticipants.aiProfileId,
        userName: user.name,
        slotIndex: matchParticipants.slotIndex,
        factionId: matchParticipants.factionId,
        coId: matchParticipants.coId,
        ready: matchParticipants.ready,
        joinedAt: matchParticipants.joinedAt,
        updatedAt: matchParticipants.updatedAt,
        outcome: matchResults.outcome,
      })
      .from(matchParticipants)
      // A seat has a result only once the match is over.
      .leftJoin(
        matchResults,
        and(
          eq(matchResults.matchId, matchParticipants.matchId),
          eq(matchResults.slotIndex, matchParticipants.slotIndex),
        ),
      )
      // Left, because a seat the server plays has no user row to join to and
      // dropping it would leave a full lobby looking half empty.
      .leftJoin(user, eq(user.id, matchParticipants.userId))
      .where(eq(matchParticipants.matchId, matchId))
      .orderBy(asc(matchParticipants.slotIndex))
      .all()
  );
}

async function queryBrowseRows(cursor: { createdAt: string; matchId: string } | null) {
  const cursorCreatedAt = cursor ? new Date(cursor.createdAt) : null;
  const cursorPredicate =
    cursor && cursorCreatedAt && !Number.isNaN(cursorCreatedAt.getTime())
      ? or(
          lt(matches.createdAt, cursorCreatedAt),
          and(eq(matches.createdAt, cursorCreatedAt), lt(matches.id, cursor.matchId)),
        )
      : undefined;
  // A lobby leaves the list when it stops counting against its host's
  // quota, so one account cannot keep more than that many listed.
  const listedSince = new Date(Date.now() - LOBBY_QUOTA.windowMs);
  const whereClause = and(
    eq(matches.isPrivate, false),
    eq(matches.phase, PUBLIC_MATCH_PHASE),
    gt(matches.createdAt, listedSince),
    cursorPredicate,
  );

  return db
    .select({
      matchId: matches.id,
      name: matches.name,
      creatorUserId: matches.creatorUserId,
      creatorName: user.name,
      mapId: matches.mapId,
      mapRevision: matches.mapRevision,
      maxPlayers: matches.maxPlayers,
      // Seats, not people: a seat the server plays fills the lobby too.
      participantCount: count(matchParticipants.slotIndex),
      settings: matches.settings,
      createdAt: matches.createdAt,
    })
    .from(matches)
    .innerJoin(user, eq(user.id, matches.creatorUserId))
    .leftJoin(matchParticipants, eq(matchParticipants.matchId, matches.id))
    .where(whereClause)
    .groupBy(
      matches.id,
      matches.name,
      matches.creatorUserId,
      user.name,
      matches.mapId,
      matches.mapRevision,
      matches.maxPlayers,
      matches.settings,
      matches.createdAt,
    )
    .having(gt(matches.maxPlayers, count(matchParticipants.slotIndex)))
    .orderBy(desc(matches.createdAt), desc(matches.id))
    .limit(MATCH_BROWSE_PAGE_SIZE + 1)
    .all();
}

async function queryBrowseParticipantRows(matchIds: readonly string[]) {
  if (matchIds.length === 0) {
    return [];
  }

  return db
    .select({
      matchId: matchParticipants.matchId,
      userName: user.name,
      aiProfileId: matchParticipants.aiProfileId,
      slotIndex: matchParticipants.slotIndex,
      factionId: matchParticipants.factionId,
      userId: matchParticipants.userId,
    })
    .from(matchParticipants)
    .leftJoin(user, eq(user.id, matchParticipants.userId))
    .where(inArray(matchParticipants.matchId, matchIds))
    .orderBy(asc(matchParticipants.matchId), asc(matchParticipants.slotIndex))
    .all();
}

async function queryMyMatchRows(viewerUserId: string) {
  return db
    .select({
      matchId: matches.id,
      name: matches.name,
      phase: matches.phase,
      creatorName: user.name,
      mapId: matches.mapId,
      mapRevision: matches.mapRevision,
      maxPlayers: matches.maxPlayers,
      participantCount: sql<number>`(
        SELECT COUNT(*)
        FROM match_participants p
        WHERE p.matchId = ${matches.id}
      )`.as("participantCount"),
      isPrivate: matches.isPrivate,
      settings: matches.settings,
      createdAt: matches.createdAt,
      updatedAt: matches.updatedAt,
      startedAt: matches.startedAt,
      activeSlotIndex: matches.activeSlotIndex,
      turnDeadlineAt: matches.turnDeadlineAt,
      viewerSlotIndex: matchParticipants.slotIndex,
      viewerFactionId: matchParticipants.factionId,
      viewerCoId: matchParticipants.coId,
      viewerReady: matchParticipants.ready,
      viewerJoinedAt: matchParticipants.joinedAt,
      viewerUpdatedAt: matchParticipants.updatedAt,
    })
    .from(matches)
    .innerJoin(user, eq(user.id, matches.creatorUserId))
    .innerJoin(
      matchParticipants,
      and(eq(matchParticipants.matchId, matches.id), eq(matchParticipants.userId, viewerUserId)),
    )
    .where(inArray(matches.phase, ONGOING_MATCH_PHASES))
    .orderBy(
      // A match that is waiting on the viewer is what they came to the page
      // for, whatever phase it is in, so it sorts above the rest.
      sql`CASE
        WHEN ${matches.phase} = 'active' AND ${matches.activeSlotIndex} = ${matchParticipants.slotIndex} THEN 0
        WHEN ${matches.phase} = 'pending' AND ${matchParticipants.ready} = 0 THEN 0
        WHEN ${matches.phase} = 'lobby' AND (${matchParticipants.ready} = 0 OR ${matchParticipants.coId} IS NULL) THEN 0
        ELSE 1
      END`,
      sql`CASE ${matches.phase}
        WHEN 'active' THEN 0
        WHEN 'starting' THEN 1
        WHEN 'lobby' THEN 2
        WHEN 'draft' THEN 3
        ELSE 4
      END`,
      desc(matches.updatedAt),
      desc(matches.id),
    )
    .all();
}

/** Every seat of the named matches, with the result recorded for each. */
async function queryMatchHistoryRows(matchIds: string[]) {
  return db
    .select({
      matchId: matches.id,
      name: matches.name,
      mapId: matches.mapId,
      mapRevision: matches.mapRevision,
      mapName: publicMapName(),
      awbwMapId: mapSources.sourceMapId,
      isPrivate: matches.isPrivate,
      settings: matches.settings,
      startedAt: matches.startedAt,
      completedAt: matches.completedAt,
      seatSlotIndex: matchParticipants.slotIndex,
      seatUserId: matchParticipants.userId,
      seatAiProfileId: matchParticipants.aiProfileId,
      seatUserName: user.name,
      seatFactionId: matchParticipants.factionId,
      seatCoId: matchParticipants.coId,
      seatOutcome: matchResults.outcome,
      seatPlacement: matchResults.placement,
      seatReason: matchResults.reason,
      pool: matches.pool,
      seatRatingBefore: ratingUpdates.ratingBefore,
      seatRatingAfter: ratingUpdates.ratingAfter,
    })
    .from(matches)
    .innerJoin(matchParticipants, eq(matchParticipants.matchId, matches.id))
    .leftJoin(user, eq(user.id, matchParticipants.userId))
    .innerJoin(maps, eq(maps.id, matches.mapId))
    .leftJoin(mapSources, and(eq(mapSources.mapId, matches.mapId), eq(mapSources.source, "awbw")))
    .leftJoin(
      matchResults,
      and(
        eq(matchResults.matchId, matchParticipants.matchId),
        eq(matchResults.slotIndex, matchParticipants.slotIndex),
      ),
    )
    .leftJoin(
      ratingUpdates,
      and(
        eq(ratingUpdates.matchId, matchParticipants.matchId),
        eq(ratingUpdates.userId, matchParticipants.userId),
      ),
    )
    .where(inArray(matches.id, matchIds))
    .orderBy(asc(matchParticipants.slotIndex))
    .all();
}

function parseMatchSettingsValue(value: unknown): MatchResult<MatchSettings> {
  try {
    const result = matchSettingsSchema.safeParse(value);
    if (!result.success) {
      const issue = result.error.issues[0];
      return err("matchInvalid", issue?.message ?? "match settings were invalid", 500);
    }
    return ok(result.data);
  } catch (error) {
    return err("matchInvalid", "match settings were invalid", 500, {
      reason: error instanceof Error ? error.message : String(error),
    });
  }
}

/**
 * What a seat is called on a screen.
 *
 * A person's name, or the opponent's. Every seat has one, so nothing that
 * draws a lobby has to hold a blank.
 */
function seatDisplayName(userName: string | null, aiProfileId: AiProfileId | null): string {
  return userName ?? (aiProfileId === null ? "Unknown" : aiSeatName(aiProfileId));
}

function toParticipantSnapshot(row: MatchParticipantRow): MatchParticipantSnapshot {
  return {
    userId: row.userId,
    aiProfileId: row.aiProfileId,
    userName: seatDisplayName(row.userName, row.aiProfileId),
    slotIndex: row.slotIndex,
    factionId: row.factionId,
    coId: row.coId,
    ready: row.ready,
    joinedAt: row.joinedAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    outcome: row.outcome,
  };
}

function toMatchBrowseSummary(
  row: MatchBrowseRow,
  settings: MatchSettings,
  seats: MatchBrowseSeat[],
): MatchBrowseSummary {
  const participantCount = Number(row.participantCount);

  return {
    matchId: row.matchId,
    name: row.name,
    creatorName: row.creatorName,
    mapId: row.mapId,
    mapRevision: row.mapRevision,
    maxPlayers: row.maxPlayers,
    participantCount,
    openSlotCount: Math.max(0, row.maxPlayers - participantCount),
    seats,
    settings,
    createdAt: row.createdAt.toISOString(),
  };
}

function toMyMatchSummary(rows: MyMatchRow[], settings: MatchSettings): MyMatchSummary {
  const row = rows[0]!;
  const participantCount = Number(row.participantCount);

  return {
    matchId: row.matchId,
    name: row.name,
    phase: row.phase,
    creatorName: row.creatorName,
    mapId: row.mapId,
    mapRevision: row.mapRevision,
    maxPlayers: row.maxPlayers,
    participantCount,
    openSlotCount: Math.max(0, row.maxPlayers - participantCount),
    isPrivate: row.isPrivate,
    settings,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    startedAt: row.startedAt === null ? null : row.startedAt.toISOString(),
    activeSlotIndex: row.activeSlotIndex,
    turnDeadlineAt: row.turnDeadlineAt === null ? null : row.turnDeadlineAt.toISOString(),
    viewerParticipants: rows
      .map((viewerRow) => ({
        slotIndex: viewerRow.viewerSlotIndex,
        factionId: viewerRow.viewerFactionId,
        coId: viewerRow.viewerCoId,
        ready: viewerRow.viewerReady,
        joinedAt: viewerRow.viewerJoinedAt.toISOString(),
        updatedAt: viewerRow.viewerUpdatedAt.toISOString(),
      }))
      .sort((a, b) => a.slotIndex - b.slotIndex),
  };
}

/** One finished match, as the report about one of its players. */
function toMatchHistoryEntry(
  rows: MatchHistoryRow[],
  settings: MatchSettings,
  playerUserId: string,
  hasReplay: boolean,
): MatchHistoryEntry {
  const row = rows[0]!;
  const seats: MatchHistorySeat[] = rows.map((seatRow) => ({
    slotIndex: seatRow.seatSlotIndex,
    userId: seatRow.seatUserId,
    aiProfileId: seatRow.seatAiProfileId,
    userName: seatDisplayName(seatRow.seatUserName, seatRow.seatAiProfileId),
    factionId: seatRow.seatFactionId,
    coId: seatRow.seatCoId,
    outcome: seatRow.seatOutcome,
    placement: seatRow.seatPlacement,
    reason: seatRow.seatReason,
    ratingBefore: seatRow.seatRatingBefore,
    ratingAfter: seatRow.seatRatingAfter,
  }));

  return {
    matchId: row.matchId,
    name: row.name,
    mapId: row.mapId,
    mapRevision: row.mapRevision,
    mapName: row.mapName,
    awbwMapId: row.awbwMapId,
    isPrivate: row.isPrivate,
    settings,
    startedAt: row.startedAt === null ? null : row.startedAt.toISOString(),
    // Only matches with a completion time are selected, so this is never null.
    completedAt: (row.completedAt ?? row.startedAt ?? new Date(0)).toISOString(),
    playerSlotIndexes: seats
      .filter((seat) => seat.userId === playerUserId)
      .map((seat) => seat.slotIndex),
    pool: row.pool,
    seats,
    hasReplay,
  };
}

function mutationJoinSlug(action: MatchMutationRequest): string | null {
  switch (action.action) {
    case "join":
    case "updateParticipant":
    // The player who left still reads the answer, by their invite.
    case "leave":
      return action.joinSlug ?? null;
    case "close":
    case "setTeam":
    case "setSeatBans":
      return null;
  }
}

function generateOpaqueToken(byteLength: number): string {
  const bytes = crypto.getRandomValues(new Uint8Array(byteLength));
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}
