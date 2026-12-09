import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { awbwMapDataSchema } from "#/awbw/schemas.ts";
import { canonicalizeAwbwMap } from "#/server_wasm.ts";
import amberValley from "../../../assets/maps/61748.json";
import { getMatchmakerStub } from "./matchmaker_service.ts";
import {
  nextSeekWidening,
  runMatchmakingPass,
  updateRankedConfirmation,
} from "./matchmaking.server.ts";

const NOW = new Date("2026-08-28T18:00:00.000Z");
const seconds = (date: Date) => Math.floor(date.getTime() / 1000);
const AT = seconds(NOW) - 3600;
const SEASON_ONE_ENDS_AT = seconds(new Date("2100-01-01T00:00:00.000Z"));

/**
 * Amber Valley with `revisions` unranked revisions, the last one current, and
 * revision 1 listed in the async pool.
 */
async function seed(revisions: number): Promise<void> {
  const imported = canonicalizeAwbwMap(awbwMapDataSchema.parse(amberValley));
  const { width, height, terrain, units } = imported.document;
  const hashes = Array.from(
    { length: revisions },
    (_, index) => `${imported.contentHash}-${index}`,
  );
  for (const hash of hashes) {
    await env.CONTENT.put(`maps/doc/v1/${hash}`, JSON.stringify({ width, height, terrain, units }));
  }

  const user = (id: string) =>
    env.DB.prepare(
      "INSERT INTO user (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, 1, ?, ?)",
    ).bind(id, id, `${id}@example.com`, AT, AT);
  const seek = (id: string) =>
    env.DB.prepare(
      "INSERT INTO seeks (userId, pool, generation, maxActiveMatches, createdAt) VALUES (?, 'async', ?, 3, ?)",
    ).bind(id, `${id}-g`, AT);
  await env.DB.batch([
    env.DB.prepare("DELETE FROM pairings"),
    env.DB.prepare("DELETE FROM match_participants"),
    env.DB.prepare("DELETE FROM matches"),
    env.DB.prepare("DELETE FROM seeks"),
    env.DB.prepare("DELETE FROM ranked_maps"),
    env.DB.prepare("DELETE FROM map_revisions"),
    env.DB.prepare("DELETE FROM maps"),
    env.DB.prepare("DELETE FROM seasons"),
    env.DB.prepare("DELETE FROM user"),
  ]);
  await env.DB.batch([
    user("first"),
    user("second"),
    // Season 1 runs past both `NOW` and the clock the durable object pairs
    // on.
    env.DB.prepare("INSERT INTO seasons (number, startsAt, endsAt) VALUES (1, ?, ?)").bind(
      AT,
      SEASON_ONE_ENDS_AT,
    ),
    env.DB.prepare(
      "INSERT INTO maps (id, name, author, currentRevision, createdAt, updatedAt) VALUES ('amber', 'Amber Valley', 'AWBW', ?, ?, ?)",
    ).bind(revisions, AT, AT),
    ...hashes.map((hash, index) =>
      env.DB.prepare(`
        INSERT INTO map_revisions
          (mapId, revision, contentHash, width, height, playerCount, propertySignature, unitSignature, createdAt)
        VALUES ('amber', ?, ?, ?, ?, 2, 'p', 'u', ?)
      `).bind(index + 1, hash, width, height, AT),
    ),
    env.DB.prepare(
      "INSERT INTO ranked_maps (season, pool, mapId, revision, addedAt) VALUES (1, 'async', 'amber', 1, ?)",
    ).bind(AT),
    seek("first"),
    seek("second"),
  ]);
}

async function pairedRevisions(): Promise<number[]> {
  const result = await env.DB.prepare("SELECT mapRevision FROM matches").all<{
    mapRevision: number;
  }>();
  return result.results.map((row) => row.mapRevision);
}

describe("runMatchmakingPass", () => {
  it("pairs on the revision a pool map was listed with, ranked or not", async () => {
    await seed(1);

    await expect(runMatchmakingPass(env.DB, "async", 1, NOW)).resolves.toBe(1);
    expect(await pairedRevisions()).toEqual([1]);
  });

  it("keeps pairing on the listed revision after the author saves another", async () => {
    await seed(2);

    await expect(runMatchmakingPass(env.DB, "async", 1, NOW)).resolves.toBe(1);
    expect(await pairedRevisions()).toEqual([1]);
  });

  it("pairs nobody on a pool map a moderator hid", async () => {
    await seed(1);
    await env.DB.prepare("UPDATE maps SET hiddenAt = ? WHERE id = 'amber'").bind(AT).run();

    await expect(runMatchmakingPass(env.DB, "async", 1, NOW)).resolves.toBe(0);
    expect(await pairedRevisions()).toEqual([]);
  });

  it("pairs nobody on a map hidden after the pass read the pool", async () => {
    await seed(1);
    // The hide lands between the pass's read of the pool and its write.
    const hidesFirst = new Proxy(env.DB, {
      get(target, property) {
        if (property === "batch") {
          return async (statements: D1PreparedStatement[]) => {
            await target.prepare("UPDATE maps SET hiddenAt = ? WHERE id = 'amber'").bind(AT).run();
            return target.batch(statements);
          };
        }
        const value: unknown = Reflect.get(target, property);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });

    await expect(runMatchmakingPass(hidesFirst, "async", 1, NOW)).resolves.toBe(0);
    expect(await pairedRevisions()).toEqual([]);
    const leftovers = await env.DB.prepare(
      "SELECT (SELECT count(*) FROM match_participants) + (SELECT count(*) FROM pairings) AS n",
    ).first<{ n: number }>();
    expect(leftovers?.n).toBe(0);
  });
});

const HOUR_SECONDS = 60 * 60;
const DAY_SECONDS = 24 * HOUR_SECONDS;

/** Settings any ranked match row in these tests can carry. */
const MATCH_SETTINGS = JSON.stringify({
  fogEnabled: false,
  startingFunds: 1000,
  hotseatEnabled: false,
  bannedCoIds: [],
});

/**
 * `count` seekers who started before the two in `seed` and are each at their
 * cap of one match, which is under way.
 */
async function seedFullSeekers(count: number): Promise<void> {
  const numbered = (statement: string) =>
    `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${count}) ${statement}`;
  await env.DB.batch([
    env.DB.prepare(
      numbered(`
        INSERT INTO user (id, name, email, emailVerified, createdAt, updatedAt)
        SELECT printf('full-%03d', i), printf('full-%03d', i), printf('full-%03d@example.com', i), 1, ?1, ?1
        FROM n
      `),
    ).bind(AT),
    env.DB.prepare(
      numbered(`
        INSERT INTO matches (
          id, name, phase, creatorUserId, mapId, mapRevision, maxPlayers,
          isPrivate, joinSlug, settings, createdAt, updatedAt, pool, season
        )
        SELECT printf('full-match-%03d', i), 'Ranked async', 'active', printf('full-%03d', i),
          'amber', 1, 2, 1, NULL, ?1, ?2, ?2, 'async', 1
        FROM n
      `),
    ).bind(MATCH_SETTINGS, AT),
    env.DB.prepare(
      numbered(`
        INSERT INTO match_participants (matchId, userId, slotIndex, factionId, coId, ready, joinedAt, updatedAt)
        SELECT printf('full-match-%03d', i), printf('full-%03d', i), 0, 1, 1, 1, ?1, ?1
        FROM n
      `),
    ).bind(AT),
    // Older than the two fresh seeks, so an oldest-first window reaches these
    // before it reaches them.
    env.DB.prepare(
      numbered(`
        INSERT INTO seeks (userId, pool, generation, maxActiveMatches, createdAt)
        SELECT printf('full-%03d', i), 'async', printf('full-%03d-g', i), 1, ?1 - i
        FROM n
      `),
    ).bind(AT - 60),
  ]);
}

/** A ranked match between `first` and `second`, paired at `createdAt` (seconds). */
async function seedEarlierPairing(options: {
  createdAt: number;
  status: "confirmed" | "refused";
  phase: "completed" | "cancelled";
}): Promise<void> {
  const { createdAt } = options;
  await env.DB.batch([
    env.DB.prepare(`
      INSERT INTO matches (
        id, name, phase, creatorUserId, mapId, mapRevision, maxPlayers,
        isPrivate, joinSlug, settings, createdAt, updatedAt, completedAt, pool, season
      )
      VALUES ('earlier', 'Ranked async', ?, 'first', 'amber', 1, 2, 1, NULL, ?, ?, ?, ?, 'async', 1)
    `).bind(options.phase, MATCH_SETTINGS, createdAt, createdAt, createdAt),
    ...["first", "second"].map((userId, slotIndex) =>
      env.DB.prepare(`
        INSERT INTO match_participants (matchId, userId, slotIndex, factionId, coId, ready, joinedAt, updatedAt)
        VALUES ('earlier', ?, ?, ?, 1, 1, ?, ?)
      `).bind(userId, slotIndex, slotIndex + 1, createdAt, createdAt),
    ),
    env.DB.prepare(`
      INSERT INTO pairings (
        id, matchId, pool, season, userOneId, userTwoId,
        userOneSeekGeneration, userTwoSeekGeneration, status, createdAt, deadlineAt, resolvedAt
      )
      VALUES ('earlier', 'earlier', 'async', 1, 'first', 'second', 'first-g', 'second-g', ?, ?, ?, ?)
    `).bind(options.status, createdAt, createdAt + DAY_SECONDS, createdAt),
  ]);
}

async function addSeeker(id: string): Promise<void> {
  await env.DB.batch([
    env.DB.prepare(
      "INSERT INTO user (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, 1, ?, ?)",
    ).bind(id, id, `${id}@example.com`, AT, AT),
    env.DB.prepare(
      "INSERT INTO seeks (userId, pool, generation, maxActiveMatches, createdAt) VALUES (?, 'async', ?, 3, ?)",
    ).bind(id, `${id}-g`, AT),
  ]);
}

/** The players of each pending pairing the pass made, each pair sorted. */
async function pendingPairs(): Promise<string[][]> {
  const result = await env.DB.prepare(
    "SELECT userOneId, userTwoId FROM pairings WHERE status = 'pending' ORDER BY userOneId",
  ).all<{ userOneId: string; userTwoId: string }>();
  return result.results.map((row) => [row.userOneId, row.userTwoId]);
}

describe("runMatchmakingPass candidate window", () => {
  it("reaches newer seekers when more than a window of older ones are full", async () => {
    await seed(1);
    await seedFullSeekers(210);

    await expect(runMatchmakingPass(env.DB, "async", 1, NOW)).resolves.toBe(1);
    expect(await pendingPairs()).toEqual([["first", "second"]]);
  });

  it("keeps a seeker who is below their cap in the window", async () => {
    await seed(1);
    // `first` may hold three matches and holds the one `seedFullSeekers`
    // would give a full seeker.
    await env.DB.batch([
      env.DB.prepare(`
        INSERT INTO matches (
          id, name, phase, creatorUserId, mapId, mapRevision, maxPlayers,
          isPrivate, joinSlug, settings, createdAt, updatedAt, pool, season
        )
        VALUES ('under-way', 'Ranked async', 'active', 'first', 'amber', 1, 2, 1, NULL, ?, ?, ?, 'async', 1)
      `).bind(MATCH_SETTINGS, AT, AT),
      env.DB.prepare(`
        INSERT INTO match_participants (matchId, userId, slotIndex, factionId, coId, ready, joinedAt, updatedAt)
        VALUES ('under-way', 'first', 0, 1, 1, 1, ?, ?)
      `).bind(AT, AT),
    ]);

    await expect(runMatchmakingPass(env.DB, "async", 1, NOW)).resolves.toBe(1);
    expect(await pendingPairs()).toEqual([["first", "second"]]);
  });
});

describe("runMatchmakingPass active-match count", () => {
  it("counts only the pool's ongoing matches against a seeker's cap", async () => {
    await seed(1);
    // `first` may hold one match. Finished and declined ones in the pool,
    // and one under way in another pool, are not held against that.
    const elsewhere = [
      { id: "finished", phase: "completed", pool: "async" },
      { id: "declined", phase: "cancelled", pool: "async" },
      { id: "fogged", phase: "active", pool: "fog_async" },
    ];
    await env.DB.batch([
      env.DB.prepare("UPDATE seeks SET maxActiveMatches = 1 WHERE userId = 'first'"),
      ...elsewhere.flatMap((match) => [
        env.DB.prepare(`
          INSERT INTO matches (
            id, name, phase, creatorUserId, mapId, mapRevision, maxPlayers,
            isPrivate, joinSlug, settings, createdAt, updatedAt, pool, season
          )
          VALUES (?, 'Ranked', ?, 'first', 'amber', 1, 2, 1, NULL, ?, ?, ?, ?, 1)
        `).bind(match.id, match.phase, MATCH_SETTINGS, AT, AT, match.pool),
        env.DB.prepare(`
          INSERT INTO match_participants (matchId, userId, slotIndex, factionId, coId, ready, joinedAt, updatedAt)
          VALUES (?, 'first', 0, 1, 1, 1, ?, ?)
        `).bind(match.id, AT, AT),
      ]),
    ]);

    await expect(runMatchmakingPass(env.DB, "async", 1, NOW)).resolves.toBe(1);
    expect(await pendingPairs()).toEqual([["first", "second"]]);
  });
});

describe("runMatchmakingPass rematch cooldown", () => {
  it("does not pair two players again soon after their last match started", async () => {
    await seed(1);
    await seedEarlierPairing({
      createdAt: seconds(NOW) - 12 * HOUR_SECONDS,
      status: "confirmed",
      phase: "completed",
    });

    await expect(runMatchmakingPass(env.DB, "async", 1, NOW)).resolves.toBe(0);
    expect(await pendingPairs()).toEqual([]);
  });

  it("pairs a cooling-down player with someone else", async () => {
    await seed(1);
    await seedEarlierPairing({
      createdAt: seconds(NOW) - 12 * HOUR_SECONDS,
      status: "confirmed",
      phase: "completed",
    });
    await addSeeker("third");

    await expect(runMatchmakingPass(env.DB, "async", 1, NOW)).resolves.toBe(1);
    expect(await pendingPairs()).toEqual([["first", "third"]]);
  });

  it("pairs the two again once the cooldown has passed", async () => {
    await seed(1);
    await seedEarlierPairing({
      createdAt: seconds(NOW) - 25 * HOUR_SECONDS,
      status: "confirmed",
      phase: "completed",
    });

    await expect(runMatchmakingPass(env.DB, "async", 1, NOW)).resolves.toBe(1);
    expect(await pendingPairs()).toEqual([["first", "second"]]);
  });

  it("does not hold apart a pair whose last pairing was declined", async () => {
    await seed(1);
    await seedEarlierPairing({
      createdAt: seconds(NOW) - HOUR_SECONDS,
      status: "refused",
      phase: "cancelled",
    });

    await expect(runMatchmakingPass(env.DB, "async", 1, NOW)).resolves.toBe(1);
    expect(await pendingPairs()).toEqual([["first", "second"]]);
  });
});

describe("matchmaker alarm", () => {
  it("wakes when a cooldown runs out and pairs the two again", async () => {
    // The durable object pairs on the clock it runs on, so this pairing is
    // placed against that clock rather than against `NOW`.
    const pairedAt = Math.floor(Date.now() / 1000) - 12 * HOUR_SECONDS;
    await seed(1);
    await seedEarlierPairing({ createdAt: pairedAt, status: "confirmed", phase: "completed" });
    const stub = getMatchmakerStub(env.MATCHMAKERS, 1, "async");

    await expect(stub.kick("async", 1)).resolves.toBe(0);
    // Both seeks are older than a day and nothing is pending, so the only
    // thing left to wake for is the end of the cooldown.
    const alarm = await runInDurableObject(stub, (_instance, state) => state.storage.getAlarm());
    expect(alarm).toBe((pairedAt + DAY_SECONDS) * 1000);

    // The day has passed.
    await env.DB.prepare("UPDATE pairings SET createdAt = createdAt - ? WHERE id = 'earlier'")
      .bind(DAY_SECONDS)
      .run();
    await expect(runDurableObjectAlarm(stub)).resolves.toBe(true);
    expect(await pendingPairs()).toEqual([["first", "second"]]);
  });
});

describe("runMatchmakingPass insert guard", () => {
  it.each(["first", "second"])(
    "does not pair %s once another pass has filled them",
    async (full) => {
      await seed(1);
      await env.DB.prepare("UPDATE seeks SET maxActiveMatches = 1 WHERE userId = ?")
        .bind(full)
        .run();
      // The pass reads the player below their cap. Before it writes, another
      // pass (another season's matchmaker, say) gives them the one match they
      // may hold.
      const racing = new Proxy(env.DB, {
        get(target, property, receiver) {
          if (property !== "batch") {
            const value: unknown = Reflect.get(target, property, receiver);
            return typeof value === "function" ? value.bind(target) : value;
          }
          return async (statements: D1PreparedStatement[]) => {
            await target.batch([
              target
                .prepare(`
                INSERT INTO matches (
                  id, name, phase, creatorUserId, mapId, mapRevision, maxPlayers,
                  isPrivate, joinSlug, settings, createdAt, updatedAt, pool, season
                )
                VALUES ('raced', 'Ranked async', 'pending', ?, 'amber', 1, 2, 1, NULL, ?, ?, ?, 'async', 1)
              `)
                .bind(full, MATCH_SETTINGS, AT, AT),
              target
                .prepare(`
                INSERT INTO match_participants (matchId, userId, slotIndex, factionId, coId, ready, joinedAt, updatedAt)
                VALUES ('raced', ?, 0, 1, NULL, 0, ?, ?)
              `)
                .bind(full, AT, AT),
            ]);
            return target.batch(statements);
          };
        },
      });

      await expect(runMatchmakingPass(racing, "async", 1, NOW)).resolves.toBe(0);
      expect(await pendingPairs()).toEqual([]);
    },
  );

  it("does not pair for a season that has ended", async () => {
    await seed(1);
    await env.DB.prepare("UPDATE seasons SET endsAt = ? WHERE number = 1").bind(seconds(NOW)).run();

    await expect(runMatchmakingPass(env.DB, "async", 1, NOW)).resolves.toBe(0);
    expect(await pendingPairs()).toEqual([]);
  });
});

describe("runMatchmakingPass season", () => {
  it("does not pair for a season that is under way but not the active one", async () => {
    await seed(1);
    // Season 0 overlaps season 1 and, being the lower number, is the active
    // one.
    await env.DB.prepare("INSERT INTO seasons (number, startsAt, endsAt) VALUES (0, ?, ?)")
      .bind(AT, seconds(NOW) + DAY_SECONDS)
      .run();

    await expect(runMatchmakingPass(env.DB, "async", 1, NOW)).resolves.toBe(0);
    expect(await pendingPairs()).toEqual([]);
  });
});

describe("declining a ranked pairing", () => {
  it("is saved and reported as saved when the matchmaker it wakes fails", async () => {
    await seed(1);
    // `first` and `second` are waiting to confirm a pairing. Once `first`
    // declines, the matchmaker pairs the two again and fails to read the
    // map it picked.
    await env.DB.batch([
      env.DB.prepare(`
        INSERT INTO matches (
          id, name, phase, creatorUserId, mapId, mapRevision, maxPlayers,
          isPrivate, joinSlug, settings, createdAt, updatedAt, pool, season
        )
        VALUES ('offered', 'Ranked async', 'pending', 'first', 'amber', 1, 2, 1, NULL, ?, ?, ?, 'async', 1)
      `).bind(MATCH_SETTINGS, AT, AT),
      ...["first", "second"].map((userId, slotIndex) =>
        env.DB.prepare(`
          INSERT INTO match_participants (matchId, userId, slotIndex, factionId, coId, ready, joinedAt, updatedAt)
          VALUES ('offered', ?, ?, ?, NULL, 0, ?, ?)
        `).bind(userId, slotIndex, slotIndex + 1, AT, AT),
      ),
      env.DB.prepare(`
        INSERT INTO pairings (
          id, matchId, pool, season, userOneId, userTwoId,
          userOneSeekGeneration, userTwoSeekGeneration, status, createdAt, deadlineAt
        )
        VALUES ('offered', 'offered', 'async', 1, 'first', 'second', 'first-g', 'second-g', 'pending', ?, ?)
      `).bind(AT, Math.floor(Date.now() / 1000) + DAY_SECONDS),
    ]);
    const documents = await env.CONTENT.list({ prefix: "maps/doc/v1/" });
    await env.CONTENT.delete(documents.objects.map((object) => object.key));

    await expect(
      updateRankedConfirmation("offered", "first", { action: "refuse" }),
    ).resolves.toBeUndefined();
    // The matchmaker the decline woke did fail. (`.then` rather than
    // `expect(...).rejects`, which would touch other properties of the RPC
    // promise and leave each of those to reject unhandled.)
    const failure = await getMatchmakerStub(env.MATCHMAKERS, 1, "async")
      .kick("async", 1)
      .then(
        () => null,
        (error: unknown) => error,
      );
    expect(String(failure)).toContain("Map content not found");
    const saved = await env.DB.prepare(
      "SELECT m.phase, p.status FROM matches m JOIN pairings p ON p.matchId = m.id WHERE m.id = 'offered'",
    ).first<{ phase: string; status: string }>();
    expect(saved).toEqual({ phase: "cancelled", status: "refused" });
  });
});

describe("matchmaker for a season that has ended", () => {
  /** Now, on the clock the durable object pairs on. */
  const clock = () => Math.floor(Date.now() / 1000);

  /** End season 1 a minute ago and start season 2, which lists the same map. */
  async function startSeasonTwo(): Promise<void> {
    const startsAt = clock() - 60;
    await env.DB.batch([
      env.DB.prepare("UPDATE seasons SET endsAt = ? WHERE number = 1").bind(startsAt),
      env.DB.prepare("INSERT INTO seasons (number, startsAt, endsAt) VALUES (2, ?, ?)").bind(
        startsAt,
        startsAt + 30 * DAY_SECONDS,
      ),
      env.DB.prepare(
        "INSERT INTO ranked_maps (season, pool, mapId, revision, addedAt) VALUES (2, 'async', 'amber', 1, ?)",
      ).bind(startsAt),
    ]);
  }

  /** Seeks started a minute ago, which the matchmaker would wake to widen. */
  async function seeksJustStarted(): Promise<void> {
    await env.DB.prepare("UPDATE seeks SET createdAt = ?")
      .bind(clock() - 60)
      .run();
    await expect(nextSeekWidening(env.DB, "async")).resolves.not.toBeNull();
  }

  /** A matchmaker with nothing stored and no alarm, as if never woken. */
  async function matchmaker(season: number) {
    const stub = getMatchmakerStub(env.MATCHMAKERS, season, "async");
    await runInDurableObject(stub, async (_instance, state) => {
      await state.storage.deleteAlarm();
      await state.storage.deleteAll();
    });
    return stub;
  }

  const alarmOf = (stub: ReturnType<typeof getMatchmakerStub>) =>
    runInDurableObject(stub, (_instance, state) => state.storage.getAlarm());

  async function pairingSeasons(): Promise<number[]> {
    const result = await env.DB.prepare(
      "SELECT p.season AS pairing, m.season AS match FROM pairings p JOIN matches m ON m.id = p.matchId ORDER BY p.season",
    ).all<{ pairing: number; match: number }>();
    for (const row of result.results) expect(row.match).toBe(row.pairing);
    return result.results.map((row) => row.pairing);
  }

  it("passes a kick to the current season, which pairs, and keeps no alarm", async () => {
    await seed(1);
    await seeksJustStarted();
    await startSeasonTwo();
    const ended = await matchmaker(1);
    const current = await matchmaker(2);

    await expect(ended.kick("async", 1)).resolves.toBe(1);
    expect(await pairingSeasons()).toEqual([2]);
    expect(await alarmOf(ended)).toBeNull();
    // The current season's matchmaker waits on the window it opened.
    expect(await alarmOf(current)).not.toBeNull();
  });

  it("pairs nobody when its alarm fires, and lets the alarm go", async () => {
    await seed(1);
    await seeksJustStarted();
    // Alone in the pool while season 1 is under way, `first` waits, and the
    // matchmaker sets an alarm to widen their seek.
    await env.DB.prepare("DELETE FROM seeks WHERE userId = 'second'").run();
    const ended = await matchmaker(1);
    await expect(ended.kick("async", 1)).resolves.toBe(0);
    expect(await alarmOf(ended)).not.toBeNull();

    await startSeasonTwo();
    await env.DB.prepare(
      "INSERT INTO seeks (userId, pool, generation, maxActiveMatches, createdAt) VALUES ('second', 'async', 'second-g', 3, ?)",
    )
      .bind(clock() - 60)
      .run();
    await matchmaker(2);

    await expect(runDurableObjectAlarm(ended)).resolves.toBe(true);
    // The pair is made in season 2, by the wake the ended season passed on.
    expect(await pairingSeasons()).toEqual([2]);
    expect(await alarmOf(ended)).toBeNull();
  });

  it("still wakes to expire its own season's confirmation windows", async () => {
    await seed(1);
    await seeksJustStarted();
    await startSeasonTwo();
    // `first` and `second` were paired in season 1 and have two hours left to
    // confirm. Their seeks would widen sooner than that.
    const deadlineAt = clock() + 2 * HOUR_SECONDS;
    await env.DB.batch([
      env.DB.prepare(`
        INSERT INTO matches (
          id, name, phase, creatorUserId, mapId, mapRevision, maxPlayers,
          isPrivate, joinSlug, settings, createdAt, updatedAt, pool, season
        )
        VALUES ('waiting', 'Ranked async', 'pending', 'first', 'amber', 1, 2, 1, NULL, ?, ?, ?, 'async', 1)
      `).bind(MATCH_SETTINGS, AT, AT),
      ...["first", "second"].map((userId, slotIndex) =>
        env.DB.prepare(`
          INSERT INTO match_participants (matchId, userId, slotIndex, factionId, coId, ready, joinedAt, updatedAt)
          VALUES ('waiting', ?, ?, ?, NULL, 0, ?, ?)
        `).bind(userId, slotIndex, slotIndex + 1, AT, AT),
      ),
      env.DB.prepare(`
        INSERT INTO pairings (
          id, matchId, pool, season, userOneId, userTwoId,
          userOneSeekGeneration, userTwoSeekGeneration, status, createdAt, deadlineAt
        )
        VALUES ('waiting', 'waiting', 'async', 1, 'first', 'second', 'first-g', 'second-g', 'pending', ?, ?)
      `).bind(AT, deadlineAt),
    ]);
    const ended = await matchmaker(1);
    await matchmaker(2);

    await expect(ended.kick("async", 1)).resolves.toBe(0);
    expect(await alarmOf(ended)).toBe(deadlineAt * 1000);
  });
});
