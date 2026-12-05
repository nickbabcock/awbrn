import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it, vi } from "vitest";
import { getAuth } from "#/auth/auth.server.ts";
import { MATCH_SOCKET_SUPERSEDED, REVIEW_REFUSED, emptySummaries } from "./match_protocol.ts";
import { forwardMatchSocket } from "./match_socket.ts";
import type { MatchSetup } from "./schemas.ts";

function seconds(date: Date): number {
  return Math.floor(date.getTime() / 1000);
}

/** A 13-character id of the shape the site hands out. */
function matchId(): string {
  return `m${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`;
}

/** A user, signed in, as the cookie a browser would send. */
async function signedIn(): Promise<{ userId: string; cookie: string }> {
  const email = `socket-${crypto.randomUUID()}@example.com`;
  const response = await getAuth().api.signUpEmail({
    body: { email, name: "Socket", password: "correct-horse-battery" },
    asResponse: true,
  });
  const { user } = (await response.clone().json()) as { user: { id: string } };
  const cookie = response.headers
    .getSetCookie()
    .map((value) => value.split(";")[0])
    .join("; ");
  return { userId: user.id, cookie };
}

/** A match row as the site keeps it, with the map and creator it names. */
async function insertMatch(options: {
  id: string;
  creatorUserId: string;
  phase: string;
  isPrivate: boolean;
  joinSlug: string | null;
}): Promise<void> {
  const now = new Date();
  const mapId = options.id.slice(0, 12);
  const settings = JSON.stringify({
    fogEnabled: false,
    startingFunds: 1000,
    hotseatEnabled: false,
    bannedCoIds: [],
    clock: { initialMs: 604_800_000, incrementMs: 172_800_000, maxBankMs: 604_800_000 },
  });
  await env.DB.batch([
    env.DB.prepare(
      "INSERT INTO maps (id, name, author, currentRevision, createdAt, updatedAt) VALUES (?, ?, ?, 1, ?, ?)",
    ).bind(mapId, "Amber Valley", "AWBW", seconds(now), seconds(now)),
    env.DB.prepare(`
      INSERT INTO map_revisions
        (mapId, revision, contentHash, width, height, playerCount, propertySignature, unitSignature, createdAt)
      VALUES (?, 1, 'hash', 20, 20, 2, 'p', 'u', ?)
    `).bind(mapId, seconds(now)),
    env.DB.prepare(`
      INSERT INTO matches
        (id, name, phase, creatorUserId, mapId, mapRevision, maxPlayers, isPrivate, joinSlug, settings, createdAt, updatedAt)
      VALUES (?, 'Sand Island', ?, ?, ?, 1, 2, ?, ?, ?, ?, ?)
    `).bind(
      options.id,
      options.phase,
      options.creatorUserId,
      mapId,
      options.isPrivate ? 1 : 0,
      options.joinSlug,
      settings,
      seconds(now),
      seconds(now),
    ),
  ]);
}

function upgrade(id: string, cookie: string | null, query = ""): Request {
  const headers = new Headers({ Upgrade: "websocket" });
  if (cookie !== null) {
    headers.set("Cookie", cookie);
  }
  return new Request(`https://awbrn.test/api/matches/${id}/ws${query}`, { headers });
}

describe("a match socket upgrade in the worker", () => {
  it("refuses an id the site would not hand out", async () => {
    const { cookie } = await signedIn();
    for (const id of [undefined, "short", "UPPERCASE1234", "unauthprobe-12345"]) {
      const response = await forwardMatchSocket(upgrade(id ?? "x", cookie), id);
      expect(response.status).toBe(400);
    }
  });

  it("refuses somebody signed out before it names a durable object", async () => {
    const owner = await signedIn();
    const id = matchId();
    await insertMatch({
      id,
      creatorUserId: owner.userId,
      phase: "active",
      isPrivate: false,
      joinSlug: null,
    });

    const response = await forwardMatchSocket(upgrade(id, null), id);
    expect(response.status).toBe(401);
  });

  it("refuses a match that does not exist or has no board yet", async () => {
    const viewer = await signedIn();
    const missing = matchId();
    expect((await forwardMatchSocket(upgrade(missing, viewer.cookie), missing)).status).toBe(404);

    const lobby = matchId();
    await insertMatch({
      id: lobby,
      creatorUserId: viewer.userId,
      phase: "lobby",
      isPrivate: false,
      joinSlug: null,
    });
    expect((await forwardMatchSocket(upgrade(lobby, viewer.cookie), lobby)).status).toBe(404);
  });

  it("limits a user's upgrades before it looks a match up", async () => {
    // A limit reached only on a match that exists would tell somebody who may
    // not watch it that it does.
    const viewer = await signedIn();
    const statuses = new Set<number>();
    // The limiter counts 10 upgrades in a fixed 10 s window. Twelve could
    // straddle two windows and never be refused; 21 sent within one period
    // span at most two windows, so one of them sees at least 11.
    for (let attempt = 0; attempt < 21; attempt += 1) {
      const id = matchId();
      statuses.add((await forwardMatchSocket(upgrade(id, viewer.cookie), id)).status);
    }
    expect([...statuses].sort()).toEqual([404, 429]);
  });
});

describe("who the match lets watch", () => {
  /** A private match between two players, read by somebody else. */
  async function privateMatch() {
    const [creator, opponent, stranger] = await Promise.all([signedIn(), signedIn(), signedIn()]);
    const id = matchId();
    const joinSlug = `slug-${crypto.randomUUID()}`;
    await insertMatch({
      id,
      creatorUserId: creator.userId,
      phase: "active",
      isPrivate: true,
      joinSlug,
    });
    const setup = {
      matchId: id,
      players: [{ userId: creator.userId }, { userId: opponent.userId }],
    } as unknown as MatchSetup;
    return { id, joinSlug, setup, creator, stranger };
  }

  it("keeps a private match from somebody without its join slug", async () => {
    const { id, joinSlug, setup, creator, stranger } = await privateMatch();
    const stub = env.MATCHES.get(env.MATCHES.idFromName(`test-${crypto.randomUUID()}`));

    await runInDurableObject(stub, async (instance) => {
      const mayWatch = (request: Request, userId: string) =>
        instance["mayWatch"](request, userId, setup);

      expect(await mayWatch(upgrade(id, stranger.cookie), stranger.userId)).toBe(false);
      expect(await mayWatch(upgrade(id, stranger.cookie, "?join=wrong"), stranger.userId)).toBe(
        false,
      );
      expect(
        await mayWatch(
          upgrade(id, stranger.cookie, `?join=${encodeURIComponent(joinSlug)}`),
          stranger.userId,
        ),
      ).toBe(true);
      expect(await mayWatch(upgrade(id, creator.cookie), creator.userId)).toBe(true);
    });
  });

  it("lets anybody signed in watch an open match", async () => {
    const owner = await signedIn();
    const stranger = await signedIn();
    const id = matchId();
    await insertMatch({
      id,
      creatorUserId: owner.userId,
      phase: "active",
      isPrivate: false,
      joinSlug: null,
    });
    const setup = { matchId: id, players: [{ userId: owner.userId }] } as unknown as MatchSetup;
    const stub = env.MATCHES.get(env.MATCHES.idFromName(`test-${crypto.randomUUID()}`));

    await runInDurableObject(stub, async (instance) => {
      expect(await instance["mayWatch"](upgrade(id, stranger.cookie), stranger.userId, setup)).toBe(
        true,
      );
    });
  });
});

describe("how many sockets one person keeps on a match", () => {
  it("closes their oldest beyond four, and nobody else's", async () => {
    const stub = env.MATCHES.get(env.MATCHES.idFromName(`test-${crypto.randomUUID()}`));

    await runInDurableObject(stub, async (instance, state) => {
      const socket = (userId: string, openedAt: number) => ({
        userId,
        openedAt,
        close: vi.fn(),
        deserializeAttachment: () => ({ userId, slotIndex: null, openedAt }),
      });
      // Opened out of order, so the oldest are found by when, not by place.
      const mine = [5, 1, 4, 2, 3].map((openedAt) => socket("mine", openedAt));
      const theirs = [0, 1, 2, 3, 4, 5].map((openedAt) => socket("theirs", openedAt));
      const newest = socket("mine", 6);
      const open = [...mine, ...theirs, newest];
      vi.spyOn(state, "getWebSockets").mockReturnValue(open as unknown as WebSocket[]);

      instance["closeExcessSockets"]("mine", newest as unknown as WebSocket);

      const closed = open.filter((ws) => ws.close.mock.calls.length > 0);
      // The newest and the three before it stay open: four tabs.
      expect(closed.map((ws) => [ws.userId, ws.openedAt])).toEqual([
        ["mine", 1],
        ["mine", 2],
      ]);
      expect(closed[0]?.close).toHaveBeenCalledWith(MATCH_SOCKET_SUPERSEDED, expect.any(String));
    });
  });
});

describe("a fogged match's past", () => {
  it("is not read to somebody holding no seat", async () => {
    // The outline alone would say which seat acted when, which is all a
    // fogged match keeps from a watcher.
    const setup = { matchId: matchId(), fogEnabled: true } as unknown as MatchSetup;
    const stub = env.MATCHES.get(env.MATCHES.idFromName(`test-${crypto.randomUUID()}`));

    await runInDurableObject(stub, async (instance) => {
      const loadReview = vi.fn(() => null);
      instance["loadReview"] = loadReview;
      const sent: unknown[] = [];
      const ws = { send: (text: string) => sent.push(JSON.parse(text)) } as unknown as WebSocket;

      instance["handleReviewRequest"](ws, { type: "reviewOutline" }, setup, null);
      instance["handleReviewRequest"](ws, { type: "reviewSeek", index: 0 }, setup, null);
      instance["handleReviewRequest"](
        ws,
        { type: "reviewSummaries", first: 1, last: 3 },
        setup,
        null,
      );
      expect(sent).toEqual([
        { type: "reviewFailed", request: "reviewOutline", message: REVIEW_REFUSED },
        { type: "reviewFailed", request: "reviewSeek", message: REVIEW_REFUSED },
        // Its log has nothing to say either, and saying so is not a failure.
        emptySummaries(null, false),
      ]);
      expect(loadReview).not.toHaveBeenCalled();

      // A seat reads its own past as before.
      instance["handleReviewRequest"](ws, { type: "reviewOutline" }, setup, 0);
      expect(loadReview).toHaveBeenCalledOnce();
    });
  });
});
