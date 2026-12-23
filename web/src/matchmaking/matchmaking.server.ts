import { and, eq, gt, lte, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import { env } from "cloudflare:workers";
import { isKnownCoId } from "#/co_roster.ts";
import {
  matchParticipants,
  matches,
  pairings,
  rankedMaps,
  ratings,
  seasons,
  seeks,
  user,
} from "#/db/global.ts";
import type { RawCol, RawRow } from "#/db/raw_sql.ts";
import { loadMapRevision, mapSlotFactionIds } from "#/maps/maps.server.ts";
import { generateMatchId } from "#/matches/match_id.ts";
import { defaultMatchClock } from "#/matches/schemas.ts";
import type { RankedPool } from "#/matches/schemas.ts";
import type { RankedConfirmationRequest } from "#/matches/schemas.ts";
import { finalizeStartingMatchIfNeeded } from "#/matches/matches.server.ts";
import { logFailure } from "#/server_log.ts";
import { nanoid } from "#/vendor/nanoid.ts";
import { resultError, UserFacingError } from "#/user_facing_error.ts";
import {
  DEFAULT_MAX_ACTIVE_MATCHES,
  HARD_MAX_ACTIVE_MATCHES,
  INITIAL_DEVIATION,
  INITIAL_RATING,
  compareUserIds,
  selectMatchmakingPairs,
  userPairKey,
  type MatchmakingCandidate,
} from "./matchmaking.ts";
import { getMatchmakerStub } from "./matchmaker_service.ts";

const CANDIDATE_LIMIT = 200;
const CONFIRMATION_WINDOW_MS = 24 * 60 * 60 * 1000;

/**
 * How long two players wait for another ranked pairing against each other
 * once a match between them has started.
 *
 * A pair that may meet again as soon as their last match ends can trade a
 * rating back and forth, or one account can feed another wins as fast as it
 * resigns. The cooldown runs from when the pairing was made, so a match that
 * lasts longer than it ends the wait, and two players who finish a long one
 * can be paired again straight away.
 *
 * A day breaks the loop of pairing, resigning and pairing again without
 * capping a small pool much: two regulars can still meet once a day. Each
 * pair still meets at most once per cooldown, so a longer one costs a small
 * pool real games. It is one number to change once the pool is known.
 *
 * Only pairings that both players confirmed count. A pairing that was
 * declined or left to expire never reached the board.
 */
const REMATCH_COOLDOWN_MS = 24 * 60 * 60 * 1000;

type SeekColumns = typeof seeks.$inferSelect;
type RatingColumns = typeof ratings.$inferSelect;
type PairingColumns = typeof pairings.$inferSelect;

interface CandidateRow extends RawRow<
  SeekColumns,
  "userId" | "pool" | "generation" | "createdAt" | "maxActiveMatches"
> {
  /** Counted by the query, not stored. */
  activeMatches: number;
  /** Null until the user has a rating in the pool, because of the outer join. */
  rating: RawCol<RatingColumns, "rating"> | null;
  deviation: RawCol<RatingColumns, "deviation"> | null;
}

type PairRow = RawRow<PairingColumns, "userOneId" | "userTwoId">;

type CooldownRow = RawRow<PairingColumns, "userOneId" | "userTwoId" | "createdAt">;

type RankedMapRow = RawRow<typeof rankedMaps.$inferSelect, "mapId" | "revision">;

export interface SeekSnapshot {
  pool: RankedPool;
  maxActiveMatches: number;
  createdAt: string;
}

export async function activeSeasonNumber(now = new Date()): Promise<number | null> {
  const db = drizzle(env.DB, { schema: { seasons } });
  const row = await db
    .select({ number: seasons.number })
    .from(seasons)
    .where(and(lte(seasons.startsAt, now), gt(seasons.endsAt, now)))
    .orderBy(seasons.number)
    .get();
  return row?.number ?? null;
}

export async function startSeek(
  userId: string,
  pool: RankedPool,
  maxActiveMatches = DEFAULT_MAX_ACTIVE_MATCHES,
): Promise<SeekSnapshot> {
  if (pool !== "async") throw new UserFacingError("this ranked pool is not open");
  if (
    !Number.isSafeInteger(maxActiveMatches) ||
    maxActiveMatches < 1 ||
    maxActiveMatches > HARD_MAX_ACTIVE_MATCHES
  ) {
    throw new UserFacingError(
      `maximum active matches must be between 1 and ${HARD_MAX_ACTIVE_MATCHES}`,
    );
  }

  const db = drizzle(env.DB, { schema: { seeks, user } });
  const account = await db
    .select({ emailVerified: user.emailVerified })
    .from(user)
    .where(eq(user.id, userId))
    .get();
  if (!account?.emailVerified)
    throw new UserFacingError("verify your email address before seeking a ranked match");

  const now = new Date();
  await db
    .insert(seeks)
    .values({ userId, pool, generation: nanoid(), maxActiveMatches, createdAt: now })
    .onConflictDoUpdate({
      target: [seeks.userId, seeks.pool],
      set: { maxActiveMatches },
    })
    .run();

  const row = await db
    .select({
      pool: seeks.pool,
      maxActiveMatches: seeks.maxActiveMatches,
      createdAt: seeks.createdAt,
    })
    .from(seeks)
    .where(and(eq(seeks.userId, userId), eq(seeks.pool, pool)))
    .get();
  // Not a refusal: the row was just written, so its absence is the database's fault.
  if (!row) throw new Error("failed to save ranked seek");

  await getMatchmakerStub(env.MATCHMAKERS, pool).kick(pool);
  return { ...row, createdAt: row.createdAt.toISOString() };
}

export async function stopSeek(userId: string, pool: RankedPool): Promise<void> {
  const db = drizzle(env.DB, { schema: { seeks } });
  await db
    .delete(seeks)
    .where(and(eq(seeks.userId, userId), eq(seeks.pool, pool)))
    .run();
}

export async function listSeeks(userId: string): Promise<SeekSnapshot[]> {
  const db = drizzle(env.DB, { schema: { seeks } });
  const rows = await db
    .select({
      pool: seeks.pool,
      maxActiveMatches: seeks.maxActiveMatches,
      createdAt: seeks.createdAt,
    })
    .from(seeks)
    .where(eq(seeks.userId, userId))
    .all();
  return rows.map((row) => ({ ...row, createdAt: row.createdAt.toISOString() }));
}

export async function updateRankedConfirmation(
  matchId: string,
  userId: string,
  action: RankedConfirmationRequest,
): Promise<void> {
  const db = drizzle(env.DB, {
    schema: { matchParticipants, matches, pairings },
  });
  const participant = await db
    .select({
      coId: matchParticipants.coId,
      phase: matches.phase,
      pool: matches.pool,
      bannedCoIds: matches.settings,
    })
    .from(matchParticipants)
    .innerJoin(matches, eq(matches.id, matchParticipants.matchId))
    .where(and(eq(matchParticipants.matchId, matchId), eq(matchParticipants.userId, userId)))
    .get();
  if (!participant || participant.phase !== "pending" || participant.pool === null) {
    throw new UserFacingError("ranked match is not awaiting your confirmation");
  }

  const now = new Date();
  switch (action.action) {
    case "selectCommander": {
      if (!isAllowedRankedCo(action.coId)) throw new UserFacingError("select an allowed commander");
      const settings =
        typeof participant.bannedCoIds === "string"
          ? (JSON.parse(participant.bannedCoIds) as { bannedCoIds?: unknown })
          : (participant.bannedCoIds as { bannedCoIds?: unknown });
      if (Array.isArray(settings.bannedCoIds) && settings.bannedCoIds.includes(action.coId)) {
        throw new UserFacingError("select an allowed commander");
      }
      await db
        .update(matchParticipants)
        .set({ coId: action.coId, ready: false, updatedAt: now })
        .where(and(eq(matchParticipants.matchId, matchId), eq(matchParticipants.userId, userId)))
        .run();
      return;
    }
    case "ready": {
      if (participant.coId === null) {
        throw new UserFacingError("select a commander before becoming ready");
      }
      await db.batch([
        db
          .update(matchParticipants)
          .set({ ready: true, updatedAt: now })
          .where(and(eq(matchParticipants.matchId, matchId), eq(matchParticipants.userId, userId))),
        db
          .update(matches)
          .set({ phase: "starting", updatedAt: now })
          .where(
            and(
              eq(matches.id, matchId),
              eq(matches.phase, "pending"),
              sql`(SELECT COUNT(*) FROM match_participants p WHERE p.matchId = ${matchId} AND p.ready = 1 AND p.coId IS NOT NULL) = 2`,
            ),
          ),
        db
          .update(pairings)
          .set({ status: "confirmed", resolvedAt: now })
          .where(
            and(
              eq(pairings.matchId, matchId),
              eq(pairings.status, "pending"),
              sql`EXISTS (SELECT 1 FROM matches m WHERE m.id = ${matchId} AND m.phase = 'starting')`,
            ),
          ),
      ]);
      const pairing = await db
        .select({ status: pairings.status })
        .from(pairings)
        .where(eq(pairings.matchId, matchId))
        .get();
      // A pending pairing means only this player is ready, which is a good first response.
      if (pairing?.status !== "confirmed" && pairing?.status !== "pending") {
        throw new UserFacingError("the ranked confirmation window has ended");
      }
      const result = await finalizeStartingMatchIfNeeded(matchId);
      if (!result.ok) throw resultError(result.error);
      return;
    }
    case "refuse": {
      const seconds = Math.floor(now.getTime() / 1000);
      const results = await env.DB.batch([
        env.DB.prepare(`
            INSERT INTO match_voids (matchId, publicReason, voidedAt)
            SELECT id, 'A player declined ranked confirmation', ?
            FROM matches WHERE id = ? AND phase = 'pending'
            ON CONFLICT(matchId) DO NOTHING
          `).bind(seconds, matchId),
        env.DB.prepare(
          "UPDATE matches SET phase = 'cancelled', completedAt = ?, updatedAt = ? WHERE id = ? AND phase = 'pending'",
        ).bind(seconds, seconds, matchId),
        env.DB.prepare(
          "UPDATE pairings SET status = 'refused', resolvedAt = ? WHERE matchId = ? AND status = 'pending'",
        ).bind(seconds, matchId),
      ]);
      if ((results[1]?.meta.changes ?? 0) !== 1) {
        throw new UserFacingError("the ranked confirmation window has ended");
      }
      // The decline is saved by now. A matchmaker that fails to pair the two
      // players again is not a reason to tell the player it failed.
      await getMatchmakerStub(env.MATCHMAKERS, participant.pool)
        .kick(participant.pool)
        .catch((error: unknown) => {
          logFailure("matchmaking.wake_failed", { matchId }, error);
        });
    }
  }
}

/**
 * Delete a banned player's seeks and close their pending pairings. Each
 * opponent keeps their seek, and the pool's matchmaker is woken to pair them.
 */
export async function withdrawFromRanked(
  database: D1Database,
  userId: string,
  now = new Date(),
): Promise<void> {
  const seconds = Math.floor(now.getTime() / 1000);
  const pending = await database
    .prepare(`
      SELECT DISTINCT m.pool
      FROM matches m
      JOIN match_participants mp ON mp.matchId = m.id
      WHERE mp.userId = ? AND m.phase = 'pending' AND m.pool IS NOT NULL
    `)
    .bind(userId)
    .all<{ pool: RankedPool }>();

  const theirPendingMatches = `
    SELECT mp.matchId FROM match_participants mp
    JOIN matches m ON m.id = mp.matchId
    WHERE mp.userId = ? AND m.phase = 'pending'
  `;
  await database.batch([
    database.prepare("DELETE FROM seeks WHERE userId = ?").bind(userId),
    database
      .prepare(`
        INSERT INTO match_voids (matchId, publicReason, voidedAt)
        SELECT id, 'A player left ranked play', ? FROM matches
        WHERE id IN (${theirPendingMatches})
        ON CONFLICT(matchId) DO NOTHING
      `)
      .bind(seconds, userId),
    // Before the match leaves the pending phase, which is how these are found.
    database
      .prepare(`
        UPDATE pairings SET status = 'refused', resolvedAt = ?
        WHERE status = 'pending' AND matchId IN (${theirPendingMatches})
      `)
      .bind(seconds, userId),
    database
      .prepare(`
        UPDATE matches SET phase = 'cancelled', completedAt = ?, updatedAt = ?
        WHERE id IN (${theirPendingMatches})
      `)
      .bind(seconds, seconds, userId),
  ]);

  await Promise.all(
    pending.results.map(({ pool }) => getMatchmakerStub(env.MATCHMAKERS, pool).kick(pool)),
  );
}

/**
 * The window of seeks one pass pairs from: the oldest that can take another
 * match, and whose player is not banned at `now`.
 *
 * A seek whose player is already at their cap cannot be paired, so letting it
 * hold a place in the window would only push a newer seek out. Seeks stay
 * when their player fills up, so a pool whose oldest seeks were all full
 * would otherwise stop pairing anyone new.
 *
 * The counts come from the pool's ongoing matches rather than from each
 * seeker's history, so a pass that walks past many full seeks costs what the
 * live matches cost and not what every finished one does.
 */
async function loadCandidateWindow(
  database: D1Database,
  pool: RankedPool,
  now: Date,
): Promise<MatchmakingCandidate[]> {
  const result = await database
    .prepare(`
      WITH ongoing AS (
        SELECT mp.userId, COUNT(*) AS activeMatches
        FROM matches m
        JOIN match_participants mp ON mp.matchId = m.id
        WHERE m.pool = ?1
          AND m.phase IN ('pending', 'starting', 'active')
          AND mp.userId IS NOT NULL
        GROUP BY mp.userId
      )
      SELECT
        s.userId,
        s.pool,
        s.generation,
        s.createdAt,
        s.maxActiveMatches,
        COALESCE(o.activeMatches, 0) AS activeMatches,
        r.rating,
        r.deviation
      FROM seeks s
      JOIN user u ON u.id = s.userId
      LEFT JOIN ongoing o ON o.userId = s.userId
      LEFT JOIN ratings r ON r.userId = s.userId AND r.pool = s.pool
      WHERE s.pool = ?1
        AND COALESCE(o.activeMatches, 0) < s.maxActiveMatches
        -- The ban deletes these seeks, but it may fail or race a new one.
        AND (u.banned IS NOT 1 OR (u.banExpires IS NOT NULL AND u.banExpires <= ?3))
      ORDER BY s.createdAt, s.userId
      LIMIT ?2
    `)
    .bind(pool, CANDIDATE_LIMIT, Math.floor(now.getTime() / 1000))
    .all<CandidateRow>();

  return result.results.map((row) => ({
    userId: row.userId,
    pool: row.pool,
    generation: row.generation,
    createdAt: new Date(row.createdAt * 1000),
    maxActiveMatches: row.maxActiveMatches,
    activeMatches: Number(row.activeMatches),
    rating: row.rating ?? INITIAL_RATING,
    deviation: row.deviation ?? INITIAL_DEVIATION,
  }));
}

/**
 * The confirmed pairings made after `startsAt` between two seekers in the
 * window: the pairs still cooling down from their last match.
 */
async function loadCooldownPairs(
  database: D1Database,
  pool: RankedPool,
  candidates: readonly MatchmakingCandidate[],
  startsAt: number,
): Promise<CooldownRow[]> {
  const result = await database
    .prepare(`
      SELECT p.userOneId, p.userTwoId, p.createdAt
      FROM pairings p
      WHERE p.pool = ?1
        AND p.userOneId IN (SELECT value FROM json_each(?2))
        AND p.userTwoId IN (SELECT value FROM json_each(?2))
        AND p.createdAt > ?3
        AND p.status = 'confirmed'
    `)
    .bind(pool, JSON.stringify(candidates.map((candidate) => candidate.userId)), startsAt)
    .all<CooldownRow>();
  return result.results;
}

/** Run one bounded pairing pass for one pool and season. */
export async function runMatchmakingPass(
  database: D1Database,
  pool: RankedPool,
  season: number,
  now = new Date(),
): Promise<number> {
  const candidates = await loadCandidateWindow(database, pool, now);
  if (candidates.length < 2) return 0;

  const activeResult = await database
    .prepare(`
      SELECT p.userOneId, p.userTwoId
      FROM pairings p
      JOIN matches m ON m.id = p.matchId
      WHERE p.pool = ? AND m.phase IN ('pending', 'starting', 'active')
    `)
    .bind(pool)
    .all<PairRow>();
  const cooldownStartsAt = Math.floor((now.getTime() - REMATCH_COOLDOWN_MS) / 1000);
  const cooldownPairs = await loadCooldownPairs(database, pool, candidates, cooldownStartsAt);
  // The pairs that cannot meet this pass: those with a match under way, and
  // those still cooling down from their last one.
  const unavailablePairs = new Set(
    [...activeResult.results, ...cooldownPairs].map((row) =>
      userPairKey(row.userOneId, row.userTwoId),
    ),
  );
  const selected = selectMatchmakingPairs(candidates, now, unavailablePairs);
  if (selected.length === 0) return 0;

  const mapResult = await database
    .prepare(`
      SELECT rm.mapId, rm.revision
      FROM ranked_maps rm
      JOIN map_revisions mr ON mr.mapId = rm.mapId AND mr.revision = rm.revision
      JOIN maps m ON m.id = rm.mapId
      WHERE rm.pool = ? AND rm.season = ? AND mr.playerCount = 2 AND m.hiddenAt IS NULL
      ORDER BY rm.mapId
      LIMIT 100
    `)
    .bind(pool, season)
    .all<RankedMapRow>();
  if (mapResult.results.length === 0) return 0;

  let created = 0;
  for (const selectedPair of selected) {
    const map = mapResult.results[randomIndex(mapResult.results.length)]!;
    const mapDocument = await loadMapRevision({ mapId: map.mapId, revision: map.revision });
    const factions = mapSlotFactionIds(mapDocument);
    const pair =
      crypto.getRandomValues(new Uint8Array(1))[0]! % 2 === 0
        ? [selectedPair.first, selectedPair.second]
        : [selectedPair.second, selectedPair.first];
    const matchId = generateMatchId();
    const pairingId = nanoid();
    const deadlineAt = new Date(now.getTime() + CONFIRMATION_WINDOW_MS);
    const canonical = [selectedPair.first, selectedPair.second].sort((a, b) =>
      compareUserIds(a.userId, b.userId),
    );
    const settings = JSON.stringify({
      fogEnabled: pool === "fog_async" || pool === "fog_live",
      startingFunds: 1000,
      hotseatEnabled: false,
      bannedCoIds: [],
      // Settings without a clock do not parse, so a pairing made without one
      // cannot be read back. The ranked pools take the same clock a host gets
      // by default until the ranked clock values are decided.
      clock: defaultMatchClock,
    });

    const results = await database.batch([
      database
        .prepare(`
          INSERT INTO matches (
            id, name, phase, creatorUserId, mapId, mapRevision, maxPlayers,
            isPrivate, joinSlug, settings, createdAt, updatedAt, pool, season
          )
          SELECT ?, ?, 'pending', ?, ?, ?, 2, 1, NULL, ?, ?, ?, ?, ?
          WHERE EXISTS (
            SELECT 1 FROM seeks WHERE userId = ? AND pool = ? AND generation = ?
          ) AND EXISTS (
            SELECT 1 FROM seeks WHERE userId = ? AND pool = ? AND generation = ?
          ) AND NOT EXISTS (
            SELECT 1
            FROM pairings p
            JOIN matches active ON active.id = p.matchId
            WHERE p.pool = ? AND p.userOneId = ? AND p.userTwoId = ?
              AND active.phase IN ('pending', 'starting', 'active')
          ) AND EXISTS (
            -- A moderator can hide the map after the pass read the pool.
            SELECT 1 FROM maps WHERE id = ? AND hiddenAt IS NULL
          )
        `)
        .bind(
          matchId,
          `Ranked ${pool}`,
          pair[0]!.userId,
          map.mapId,
          map.revision,
          settings,
          Math.floor(now.getTime() / 1000),
          Math.floor(now.getTime() / 1000),
          pool,
          season,
          selectedPair.first.userId,
          pool,
          selectedPair.first.generation,
          selectedPair.second.userId,
          pool,
          selectedPair.second.generation,
          pool,
          canonical[0]!.userId,
          canonical[1]!.userId,
          map.mapId,
        ),
      ...pair.map((candidate, slotIndex) =>
        database
          .prepare(`
            INSERT INTO match_participants (
              matchId, userId, slotIndex, factionId, coId, ready, joinedAt, updatedAt
            )
            SELECT ?, ?, ?, ?, NULL, 0, ?, ? FROM matches WHERE id = ?
          `)
          .bind(
            matchId,
            candidate.userId,
            slotIndex,
            factions[slotIndex]!,
            Math.floor(now.getTime() / 1000),
            Math.floor(now.getTime() / 1000),
            matchId,
          ),
      ),
      database
        .prepare(`
          INSERT INTO pairings (
            id, matchId, pool, season, userOneId, userTwoId,
            userOneSeekGeneration, userTwoSeekGeneration, status, createdAt, deadlineAt
          )
          SELECT ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ? FROM matches WHERE id = ?
        `)
        .bind(
          pairingId,
          matchId,
          pool,
          season,
          canonical[0]!.userId,
          canonical[1]!.userId,
          canonical[0]!.generation,
          canonical[1]!.generation,
          Math.floor(now.getTime() / 1000),
          Math.floor(deadlineAt.getTime() / 1000),
          matchId,
        ),
    ]);
    if ((results[0]?.meta.changes ?? 0) === 1) {
      created += 1;
      unavailablePairs.add(userPairKey(selectedPair.first.userId, selectedPair.second.userId));
    }
  }
  return created;
}

/** Expire every confirmation window which is still pending. */
export async function expirePendingPairings(
  database: D1Database,
  now = new Date(),
): Promise<number> {
  const seconds = Math.floor(now.getTime() / 1000);
  const results = await database.batch([
    // A player who let the window close is a player who has stopped looking.
    // Their seek stops with it, because the next pairing would take another
    // opponent out of the pool for 24 hours to reach the same end. The player
    // starts the seek again themselves. A player who declined made a choice
    // and keeps their seek; only silence pauses it.
    //
    // This runs before the pairing rows leave the pending status, which is
    // what makes the select above find them.
    database
      .prepare(`
      DELETE FROM seeks
      WHERE EXISTS (
        SELECT 1
        FROM pairings p
        JOIN match_participants mp ON mp.matchId = p.matchId
        WHERE p.status = 'pending'
          AND p.deadlineAt <= ?
          AND mp.ready = 0
          AND mp.userId = seeks.userId
          AND p.pool = seeks.pool
          -- A seek started again after this pairing is a new seek. The
          -- generation tells the two apart, so an expired window only stops
          -- the seek which it came from.
          AND seeks.generation = CASE
            WHEN seeks.userId = p.userOneId THEN p.userOneSeekGeneration
            ELSE p.userTwoSeekGeneration
          END
      )
    `)
      .bind(seconds),
    database
      .prepare(`
      INSERT INTO match_voids (matchId, publicReason, voidedAt)
      SELECT matchId, 'Ranked confirmation expired', ?
      FROM pairings
      WHERE status = 'pending' AND deadlineAt <= ?
      ON CONFLICT(matchId) DO NOTHING
    `)
      .bind(seconds, seconds),
    database
      .prepare(`
      UPDATE matches
      SET phase = 'cancelled', completedAt = ?, updatedAt = ?
      WHERE id IN (
        SELECT matchId FROM pairings WHERE status = 'pending' AND deadlineAt <= ?
      ) AND phase = 'pending'
    `)
      .bind(seconds, seconds, seconds),
    database
      .prepare(`
      UPDATE pairings
      SET status = 'expired', resolvedAt = ?
      WHERE status = 'pending' AND deadlineAt <= ?
    `)
      .bind(seconds, seconds),
  ]);
  return results[3]?.meta.changes ?? 0;
}

export async function nextPairingDeadline(
  database: D1Database,
  pool: RankedPool,
): Promise<number | null> {
  const row = await database
    .prepare(
      "SELECT MIN(deadlineAt) AS deadlineAt FROM pairings WHERE pool = ? AND status = 'pending'",
    )
    .bind(pool)
    .first<{ deadlineAt: RawCol<PairingColumns, "deadlineAt"> | null }>();
  return row?.deadlineAt == null ? null : row.deadlineAt * 1000;
}

/**
 * When the first cooldown between two seekers in the window runs out.
 *
 * The other things that keep a pair apart end with an event that wakes the
 * matchmaker (a match that ends, a seek, a refusal) or already have an alarm
 * (a confirmation deadline, a seek that widens). A cooldown ends only
 * because time passes. Without an alarm for it, two players who are the only
 * ones seeking would wait for some unrelated event long after their cooldown
 * had run out.
 */
export async function nextRematch(
  database: D1Database,
  pool: RankedPool,
  now = new Date(),
): Promise<number | null> {
  const candidates = await loadCandidateWindow(database, pool, now);
  if (candidates.length < 2) return null;
  const startsAt = Math.floor((now.getTime() - REMATCH_COOLDOWN_MS) / 1000);
  const cooling = await loadCooldownPairs(database, pool, candidates, startsAt);
  if (cooling.length === 0) return null;
  const earliest = Math.min(...cooling.map((row) => row.createdAt));
  return earliest * 1000 + REMATCH_COOLDOWN_MS;
}

/** The next complete-hour boundary that widens a seek which is still limited. */
export async function nextSeekWidening(
  database: D1Database,
  pool: RankedPool,
  now = new Date(),
): Promise<number | null> {
  const nowSeconds = Math.floor(now.getTime() / 1000);
  const result = await database
    .prepare(`
      SELECT createdAt
      FROM seeks
      WHERE pool = ? AND createdAt > ? AND createdAt <= ?
      ORDER BY createdAt
      LIMIT ?
    `)
    .bind(pool, nowSeconds - 24 * 60 * 60, nowSeconds, CANDIDATE_LIMIT)
    .all<RawRow<SeekColumns, "createdAt">>();
  let next: number | null = null;
  for (const row of result.results) {
    const ageHours = Math.floor((nowSeconds - row.createdAt) / (60 * 60));
    const boundary = (row.createdAt + (ageHours + 1) * 60 * 60) * 1000;
    if (next === null || boundary < next) next = boundary;
  }
  return next;
}

function randomIndex(length: number): number {
  const range = Math.floor(0x1_0000_0000 / length) * length;
  const values = new Uint32Array(1);
  do crypto.getRandomValues(values);
  while (values[0]! >= range);
  return values[0]! % length;
}

export function isAllowedRankedCo(coId: number): boolean {
  return isKnownCoId(coId);
}
