import { env } from "cloudflare:workers";
import { makeSignature } from "better-auth/crypto";
import { describe, expect, it } from "vitest";
import { getAuth } from "#/auth/auth.server.ts";
import { matchReplayKey } from "./replay_archive.ts";
import { serveMatchReplay } from "./replay_access.server.ts";

function seconds(date: Date): number {
  return Math.floor(date.getTime() / 1000);
}

/** A 13-character id of the shape the site hands out. */
function matchId(): string {
  return `m${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`;
}

/**
 * A user and the session cookie a signed-in browser sends. Written directly
 * rather than signed up, as match_socket.worker.test.ts explains; a role given is
 * written to the user row, which is where the moderator's grant is read from.
 */
async function signedIn(
  role?: string,
  { banned = false }: { banned?: boolean } = {},
): Promise<{ userId: string; cookie: string }> {
  const auth = await getAuth().$context;
  const id = crypto.randomUUID();
  const user = await auth.internalAdapter.createUser(
    { email: `replay-${id}@example.com`, name: `Replay ${id.slice(0, 8)}` },
    { method: "test" },
  );
  if (role !== undefined) {
    await env.DB.prepare("UPDATE user SET role = ? WHERE id = ?").bind(role, user.id).run();
  }
  const { token } = await auth.internalAdapter.createSession(user.id);
  // A ban that lands while a session is open: better-auth refuses to open
  // one for a user who is already banned.
  if (banned) {
    await env.DB.prepare("UPDATE user SET banned = 1 WHERE id = ?").bind(user.id).run();
  }
  const signed = `${token}.${await makeSignature(token, auth.secret)}`;
  return { userId: user.id, cookie: `${auth.authCookies.sessionToken.name}=${signed}` };
}

interface StoredMatch {
  phase?: string;
  isPrivate: boolean;
  joinSlug?: string | null;
  pool?: string | null;
  /** The users seated in it, the first of them its creator. */
  seats: string[];
  /** Whether its archive was written. */
  archived?: boolean;
}

const ARCHIVE = JSON.stringify({ version: 1, setup: {}, actions: [] });

/** A match row as the site keeps it, its seats, and its archive in the bucket. */
async function storeMatch(options: StoredMatch): Promise<string> {
  const id = matchId();
  const now = seconds(new Date());
  const mapId = id.slice(0, 12);
  const pool = options.pool ?? null;
  const settings = JSON.stringify({
    fogEnabled: true,
    startingFunds: 1000,
    hotseatEnabled: false,
    bannedCoIds: [],
    clock: { initialMs: 604_800_000, incrementMs: 172_800_000, maxBankMs: 604_800_000 },
  });
  await env.DB.batch([
    env.DB.prepare(
      "INSERT OR IGNORE INTO seasons (number, startsAt, endsAt) VALUES (1, ?, ?)",
    ).bind(now - 86_400, now + 86_400),
    env.DB.prepare(
      "INSERT INTO maps (id, name, author, currentRevision, createdAt, updatedAt) VALUES (?, ?, ?, 1, ?, ?)",
    ).bind(mapId, "Amber Valley", "AWBW", now, now),
    env.DB.prepare(`
      INSERT INTO map_revisions
        (mapId, revision, contentHash, width, height, playerCount, propertySignature, unitSignature, createdAt)
      VALUES (?, 1, 'hash', 20, 20, 2, 'p', 'u', ?)
    `).bind(mapId, now),
    env.DB.prepare(`
      INSERT INTO matches
        (id, name, phase, creatorUserId, mapId, mapRevision, maxPlayers, isPrivate, joinSlug,
         settings, createdAt, updatedAt, pool, season)
      VALUES (?, 'Sand Island', ?, ?, ?, 1, 2, ?, ?, ?, ?, ?, ?, ?)
    `).bind(
      id,
      options.phase ?? "completed",
      options.seats[0]!,
      mapId,
      options.isPrivate ? 1 : 0,
      options.joinSlug ?? null,
      settings,
      now,
      now,
      pool,
      pool === null ? null : 1,
    ),
    ...options.seats.map((userId, slotIndex) =>
      env.DB.prepare(`
        INSERT INTO match_participants
          (matchId, userId, slotIndex, factionId, coId, ready, joinedAt, updatedAt)
        VALUES (?, ?, ?, ?, 1, 1, ?, ?)
      `).bind(id, userId, slotIndex, slotIndex + 1, now, now),
    ),
  ]);
  if (options.archived ?? true) {
    await env.CONTENT.put(matchReplayKey(id), ARCHIVE, {
      // What an archive uploaded before this rule was written still carries.
      httpMetadata: {
        contentType: "application/json; charset=utf-8",
        cacheControl: "public, max-age=31536000, immutable",
      },
    });
  }
  return id;
}

function replayRequest(id: string, cookie: string | null = null, query = ""): Request {
  const headers = new Headers();
  if (cookie !== null) {
    headers.set("Cookie", cookie);
  }
  return new Request(`https://awbrn.test/replays/${id}.json${query}`, { headers });
}

async function expectRefused(response: Response): Promise<void> {
  expect(response.status).toBe(404);
  expect(response.headers.get("Cache-Control")).toBe("no-store");
  expect(await response.text()).not.toContain("version");
}

async function expectPrivateArchive(response: Response): Promise<void> {
  expect(response.status).toBe(200);
  expect(response.headers.get("Cache-Control")).toBe("private, no-store");
  expect(response.headers.get("Vary")).toBe("Cookie");
  expect(await response.text()).toBe(ARCHIVE);
}

describe("serving a match's archive", () => {
  it("serves a public match's archive to anyone, cached for a day", async () => {
    const owner = await signedIn();
    const id = await storeMatch({ isPrivate: false, seats: [owner.userId] });

    const response = await serveMatchReplay(replayRequest(id), id);

    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe(
      "public, max-age=86400, stale-while-revalidate=86400",
    );
    expect(response.headers.get("Content-Type")).toBe("application/json; charset=utf-8");
    expect(await response.text()).toBe(ARCHIVE);
  });

  it("serves a confirmed ranked match, which is stored private, to anyone", async () => {
    const [a, b] = await Promise.all([signedIn(), signedIn()]);
    const id = await storeMatch({ isPrivate: true, pool: "async", seats: [a.userId, b.userId] });

    const response = await serveMatchReplay(replayRequest(id), id);

    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toMatch(/^public,/);
  });

  it("refuses a private match's archive to a stranger, signed in or not", async () => {
    const [owner, stranger] = await Promise.all([signedIn(), signedIn()]);
    const id = await storeMatch({
      isPrivate: true,
      joinSlug: `slug-${id8()}`,
      seats: [owner.userId],
    });

    await expectRefused(await serveMatchReplay(replayRequest(id), id));
    await expectRefused(await serveMatchReplay(replayRequest(id, stranger.cookie), id));
    await expectRefused(
      await serveMatchReplay(replayRequest(id, stranger.cookie, "?join=wrong"), id),
    );
  });

  it("serves a private match's archive to its seats, uncached", async () => {
    const [creator, seated] = await Promise.all([signedIn(), signedIn()]);
    const id = await storeMatch({ isPrivate: true, seats: [creator.userId, seated.userId] });

    await expectPrivateArchive(await serveMatchReplay(replayRequest(id, creator.cookie), id));
    await expectPrivateArchive(await serveMatchReplay(replayRequest(id, seated.cookie), id));
  });

  it("serves a private match's archive to a holder of its invite link", async () => {
    const owner = await signedIn();
    const joinSlug = `slug-${id8()}`;
    const id = await storeMatch({ isPrivate: true, joinSlug, seats: [owner.userId] });

    await expectPrivateArchive(
      await serveMatchReplay(replayRequest(id, null, `?join=${joinSlug}`), id),
    );
    const download = await serveMatchReplay(
      replayRequest(id, null, `?download=1&join=${joinSlug}`),
      id,
    );
    expect(download.status).toBe(200);
    expect(download.headers.get("Content-Disposition")).toContain("attachment");
  });

  it("serves a private match's archive to a moderator, read from the database", async () => {
    const [owner, moderator] = await Promise.all([signedIn(), signedIn("moderator")]);
    const id = await storeMatch({ isPrivate: true, seats: [owner.userId] });

    await expectPrivateArchive(await serveMatchReplay(replayRequest(id, moderator.cookie), id));
  });

  it("takes a moderator's grant away with a ban, and leaves a banned player their own seat", async () => {
    const [owner, bannedModerator, bannedPlayer] = await Promise.all([
      signedIn(),
      signedIn("moderator", { banned: true }),
      signedIn(undefined, { banned: true }),
    ]);
    const id = await storeMatch({ isPrivate: true, seats: [owner.userId, bannedPlayer.userId] });

    await expectRefused(await serveMatchReplay(replayRequest(id, bannedModerator.cookie), id));
    await expectPrivateArchive(await serveMatchReplay(replayRequest(id, bannedPlayer.cookie), id));
  });

  it("does not serve an archive before its match is recorded as over", async () => {
    const owner = await signedIn();
    // The archive is written just before the match row says it ended; a write
    // that failed between the two leaves this state until it is retried.
    const id = await storeMatch({ phase: "active", isPrivate: false, seats: [owner.userId] });

    await expectRefused(await serveMatchReplay(replayRequest(id, owner.cookie), id));
  });

  it("answers not found for a match with no archive, no match, or an id that names none", async () => {
    const owner = await signedIn();
    const id = await storeMatch({ isPrivate: false, seats: [owner.userId], archived: false });

    await expectRefused(await serveMatchReplay(replayRequest(id), id));
    const unknown = matchId();
    await expectRefused(await serveMatchReplay(replayRequest(unknown), unknown));
    for (const malformed of ["abc", "UPPERCASE1234", "../../secrets", ""]) {
      await expectRefused(await serveMatchReplay(replayRequest("x"), malformed));
    }
  });
});

function id8(): string {
  return crypto.randomUUID().slice(0, 8);
}
