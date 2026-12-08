import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { makeSignature } from "better-auth/crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { startDurableObjectBeforeTests } from "../../test/durable_objects.ts";
import {
  blueUnitAt,
  closeHost,
  fogSetup,
  playFogTurn,
  readHostSends,
  socket,
  unitsIn,
} from "../../test/match_host_fixture.ts";
import { getAuth, getRequestSession } from "#/auth/auth.server.ts";
import { SOCKET_STALE } from "#/build_id.ts";
import { WasmMatch, WasmMatchReview, type GameCommand } from "#/wasm/awbrn_server.js";
import {
  arrivalBoard,
  MATCH_SOCKET_SUPERSEDED,
  type ReviewStateMessage,
} from "./match_protocol.ts";
import { forwardMatchSocket } from "./match_socket.ts";
import { SOCKET_MESSAGE_TOO_BIG, SOCKET_TOO_MANY_MESSAGES } from "#/sockets/socket_limits.ts";
import type { MatchDurableObject } from "./match_durable_object.ts";
import { SEEK_GAP_MS } from "./match_session.ts";
import type { MatchSetup } from "./schemas.ts";

function seconds(date: Date): number {
  return Math.floor(date.getTime() / 1000);
}

/** A 13-character id of the shape the site hands out. */
function matchId(): string {
  return `m${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`;
}

/**
 * A user, signed in, as the cookies a browser would send: the session's token
 * and the copy of the session the site caches in a cookie, which it then
 * believes for minutes without reading the user again.
 *
 * The user and its session are written directly, the token signed with the
 * site's secret as better-auth's own test helpers sign in, and the copy is the
 * one the site hands a browser that sends the token alone. Signing up would
 * hash a password, tens of milliseconds a user and several times that under
 * load, and none of these tests is about passwords; auth.server.test.ts signs
 * up for real. A role given is the user's when the copy is made.
 */
async function signedIn(role?: string): Promise<{ userId: string; cookie: string }> {
  const auth = await getAuth().$context;
  const user = await auth.internalAdapter.createUser(
    { email: `socket-${crypto.randomUUID()}@example.com`, name: "Socket" },
    { method: "test" },
  );
  if (role !== undefined) {
    await env.DB.prepare("UPDATE user SET role = ? WHERE id = ?").bind(role, user.id).run();
  }
  const { token } = await auth.internalAdapter.createSession(user.id);
  const signed = `${token}.${await makeSignature(token, auth.secret)}`;
  const sessionCookie = `${auth.authCookies.sessionToken.name}=${signed}`;
  const { headers } = await getAuth().api.getSession({
    headers: new Headers({ cookie: sessionCookie }),
    returnHeaders: true,
  });
  const cached = headers.getSetCookie().map((value) => value.split(";")[0]!);
  if (!cached.some((pair) => pair.startsWith(`${auth.authCookies.sessionData.name}=`))) {
    throw new Error("the site cached no copy of the session");
  }
  return { userId: user.id, cookie: [sessionCookie, ...cached].join("; ") };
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

startDurableObjectBeforeTests(env.MATCHES);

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

  it("refuses a page that names no build before it looks anything up", async () => {
    const limit = vi.spyOn(env.WS_UPGRADE_RATE_LIMITER, "limit");
    const viewer = await signedIn();
    const id = matchId();
    try {
      // From before builds were named: refused outright, so it never opens
      // a socket to retry at once after.
      for (const cookie of [null, viewer.cookie]) {
        expect((await forwardMatchSocket(upgrade(id, cookie), id, "build-2")).status).toBe(426);
      }
      expect(limit).not.toHaveBeenCalled();
      // One that names another build is the durable object's to tell: a
      // worker of the last build may serve a page of the next.
      const named = await forwardMatchSocket(upgrade(id, null, "?build=build-1"), id, "build-2");
      expect(named.status).toBe(401);
    } finally {
      limit.mockRestore();
    }
  });

  it("limits a user's upgrades before it looks a match up", async () => {
    // A limit reached only on a match that exists would tell somebody who may
    // not watch it that it does.
    const viewer = await signedIn();
    const lobby = matchId();
    await insertMatch({
      id: lobby,
      creatorUserId: viewer.userId,
      phase: "lobby",
      isPrivate: false,
      joinSlug: null,
    });
    const limit = vi
      .spyOn(env.WS_UPGRADE_RATE_LIMITER, "limit")
      .mockResolvedValue({ success: false });
    try {
      for (const id of [matchId(), lobby]) {
        expect((await forwardMatchSocket(upgrade(id, viewer.cookie), id)).status).toBe(429);
      }
      expect(limit).toHaveBeenCalledWith({ key: `user:${viewer.userId}` });
    } finally {
      limit.mockRestore();
    }
  });
});

describe("who the match lets watch", () => {
  it("opens a socket for a seat or a watcher it lets in, and is a missing match to anybody else", async () => {
    const [creator, opponent, stranger, moderator] = await Promise.all([
      signedIn(),
      signedIn(),
      signedIn(),
      signedIn(),
    ]);
    await env.DB.prepare("UPDATE user SET role = 'moderator' WHERE id = ?")
      .bind(moderator.userId)
      .run();
    const id = matchId();
    const joinSlug = `slug-${crypto.randomUUID()}`;
    await insertMatch({
      id,
      creatorUserId: creator.userId,
      phase: "active",
      isPrivate: true,
      joinSlug,
    });
    const board = fogSetup(false);
    const seats = [creator.userId, opponent.userId];
    const setup: MatchSetup = {
      ...board,
      matchId: id,
      creatorUserId: creator.userId,
      players: board.players.map((player, slot) => ({ ...player, userId: seats[slot]! })),
    };
    const absent = matchId();
    const missing = await forwardMatchSocket(upgrade(absent, stranger.cookie), absent);
    // The same answer the worker gives for a match that does not exist.
    const refused = [missing.status, await missing.text()];
    expect(refused[0]).toBe(404);
    const stub = env.MATCHES.get(env.MATCHES.idFromName(`test-${crypto.randomUUID()}`));

    await runInDurableObject(stub, async (instance) => {
      instance["appendEvent"]({ kind: "setup", payload: setup });
      const mayWatch = vi.spyOn(instance as unknown as { mayWatch(): unknown }, "mayWatch");
      const open = async (user: { userId: string; cookie: string }, query = "") => {
        const response: Response = await instance["handleWebSocketUpgrade"](
          upgrade(id, user.cookie, query),
          user.userId,
          setup,
        );
        return [response.status, response.status === 101 ? "" : await response.text()];
      };
      try {
        expect(await open(stranger)).toEqual(refused);
        expect(await open(stranger, "?join=wrong")).toEqual(refused);
        expect(instance["ctx"].getWebSockets()).toHaveLength(0);
        expect(await open(stranger, `?join=${encodeURIComponent(joinSlug)}`)).toEqual([101, ""]);
        expect(await open(moderator)).toEqual([101, ""]);

        // A seat is let in without being asked whether it may watch.
        mayWatch.mockClear();
        expect(await open(opponent)).toEqual([101, ""]);
        expect(mayWatch).not.toHaveBeenCalled();
        expect(instance["ctx"].getWebSockets()).toHaveLength(3);
      } finally {
        await closeHost(instance);
      }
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

  it("stops letting a moderator watch once the role is taken away, though their cached session still names it", async () => {
    const owner = await signedIn();
    const former = await signedIn("moderator");
    await env.DB.prepare("UPDATE user SET role = 'user' WHERE id = ?").bind(former.userId).run();
    const cachedSession = await getRequestSession(upgrade("any", former.cookie));
    expect(cachedSession?.user.role).toBe("moderator");
    const id = matchId();
    await insertMatch({
      id,
      creatorUserId: owner.userId,
      phase: "active",
      isPrivate: true,
      joinSlug: `slug-${crypto.randomUUID()}`,
    });
    const setup = { matchId: id, players: [{ userId: owner.userId }] } as unknown as MatchSetup;
    const stub = env.MATCHES.get(env.MATCHES.idFromName(`test-${crypto.randomUUID()}`));

    await runInDurableObject(stub, async (instance) => {
      expect(await instance["mayWatch"](upgrade(id, former.cookie), former.userId, setup)).toBe(
        false,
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

describe("somebody watching a fogged match", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("is sent nothing as the seats act, and no board or unit on opening the match", () => {
    const { watched, opening } = playFogTurn();
    // Nothing at all, so neither how many actions a seat takes nor when.
    expect(watched.length).toBeGreaterThan(0);
    for (const message of watched) {
      expect(message).toBeUndefined();
    }
    // The board is null, as its type says, not left out.
    expect(opening).toEqual({ gameState: null });
    expect(unitsIn([watched, opening])).toEqual([]);
  });

  it("is told no action's place in the log, while each seat is told only its own outline's", () => {
    const setup = fogSetup();
    const game = new WasmMatch(setup);
    const review = new WasmMatchReview(setup, []);
    const open = new WasmMatch(fogSetup(false));
    try {
      const commands: [number, () => GameCommand][] = [
        [0, () => ({ type: "endTurn" })],
        // Blue Moon's Tank moves inside the fog, where Orange Star cannot see it.
        [
          1,
          () => ({
            type: "moveUnit",
            unit_id: blueUnitAt(game, 12, 0),
            path: [
              { x: 12, y: 0 },
              { x: 12, y: 1 },
              { x: 12, y: 2 },
            ],
            action: { type: "wait" },
          }),
        ],
        [1, () => ({ type: "endTurn" })],
        [0, () => ({ type: "endTurn" })],
      ];
      for (const [slot, command] of commands) {
        const response = game.process_action(slot, command());
        review.append(response.storedActionEvent);
        // Nothing for a watcher, so no index or boundary either.
        expect(response.spectatorMessage).toBeUndefined();
        for (const seat of [0, 1]) {
          // A seat is told no more than the outline it may read says.
          const outline = review.outline(seat)!.boundaries;
          expect(response.playerMessagesBySlot[String(seat)]).toMatchObject({
            index: outline.length - 1,
            boundary: outline[outline.length - 1],
          });
        }
      }
      expect(review.outline(undefined)).toBeUndefined();
      // A watcher opening the match is given no board, and so not how many
      // actions it holds, which each seat's board says.
      expect(game.spectatorGameState()).toEqual({ gameState: null });
      expect(game.playerGameState(0).latestIndex).toBe(commands.length);
      // A match that shows watchers its board tells them the same count.
      open.process_action(0, { type: "endTurn" });
      expect(open.spectatorGameState().gameState?.latestIndex).toBe(1);
    } finally {
      game.free();
      review.free();
      open.free();
    }
  });

  it("opens on the map alone, told the match is fogged, with null for the board", async () => {
    const { setup, events } = playFogTurn();
    const stub = env.MATCHES.get(env.MATCHES.idFromName(`test-${crypto.randomUUID()}`));
    await runInDurableObject(stub, async (instance) => {
      try {
        const host = readHostSends(instance);
        instance["appendEvent"]({ kind: "setup", payload: setup });
        for (const event of events) instance["appendEvent"]({ kind: "action", payload: event });
        // The match lets this watcher in; who may watch is tested apart.
        instance["mayWatch"] = async () => true;
        await instance["handleWebSocketUpgrade"](
          new Request("https://awbrn.test/ws"),
          "watcher",
          setup,
        );
        const sent = host.sent();
        const opening = sent.find((message) => message.type === "initialBoard");
        expect(opening).toMatchObject({ type: "initialBoard", gameState: null });
        expect(sent).toContainEqual({ type: "spectatorNotice", fogActive: true });
        expect(sent).toContainEqual(
          expect.objectContaining({ type: "connected", slotIndex: null }),
        );
        expect(unitsIn(sent)).toEqual([]);
      } finally {
        await closeHost(instance);
      }
    });
  });

  it("is sent the clock as a turn ends, and not as a seat acts within it", async () => {
    const { setup, events } = playFogTurn();
    const stub = env.MATCHES.get(env.MATCHES.idFromName(`test-${crypto.randomUUID()}`));
    vi.spyOn(console, "error").mockImplementation(() => {});
    await runInDurableObject(stub, async (instance) => {
      try {
        const host = readHostSends(instance);
        instance["appendEvent"]({ kind: "setup", payload: setup });
        // Orange Star has ended its turn: Blue Moon is on the move.
        instance["appendEvent"]({ kind: "action", payload: events[0]! });
        // The match lets this watcher in; who may watch is tested apart.
        instance["mayWatch"] = async () => true;
        await instance["handleWebSocketUpgrade"](
          new Request("https://awbrn.test/ws"),
          "watcher",
          setup,
        );
        expect(host.sent()).toContainEqual(
          expect.objectContaining({ type: "clock", activeSlot: 1 }),
        );
        host.clear();

        const seat = socket(1, "user_bm");
        const [, ...blueTurn] = events;
        for (const event of blueTurn) {
          await instance.webSocketMessage(seat.ws, JSON.stringify(event.command));
        }
        expect(seat.sent).toEqual([]);
        // Nothing for the moves, which would say when Blue Moon acted; the
        // turn's end hands the turn on, and every connection is told.
        expect(host.sent()).toEqual([expect.objectContaining({ type: "clock", activeSlot: 0 })]);
      } finally {
        await closeHost(instance);
      }
    });
  });

  it("is refused every reading of the past, and the match is not rebuilt to say so", async () => {
    const { setup, events } = playFogTurn();
    const stub = env.MATCHES.get(env.MATCHES.idFromName(`test-${crypto.randomUUID()}`));
    await runInDurableObject(stub, async (instance) => {
      instance["appendEvent"]({ kind: "setup", payload: setup });
      for (const event of events) instance["appendEvent"]({ kind: "action", payload: event });
      const rebuild = vi.spyOn(instance as unknown as { loadReview(): unknown }, "loadReview");
      const { ws, sent } = socket(null, "watcher");
      for (const question of [
        { type: "reviewOutline" },
        { type: "reviewSeek", index: 2, seek: 1 },
        { type: "reviewSeek", index: null, seek: 1 },
        { type: "reviewSummaries", first: 1, last: 5 },
      ]) {
        await instance.webSocketMessage(ws, JSON.stringify(question));
      }
      const refused = (request: string) => ({ type: "reviewFailed", request, reason: "refused" });
      expect(sent).toEqual([
        refused("reviewOutline"),
        { ...refused("reviewSeek"), seek: 1 },
        { ...refused("reviewSeek"), seek: 1 },
        // Its log has nothing to say either, and saying so is not a failure.
        { type: "reviewSummaries", slotIndex: null, outcome: "withheld" },
      ]);
      expect(rebuild).not.toHaveBeenCalled();

      // A seat of the same match is answered as before.
      const seat = socket(0, "user_os");
      await instance.webSocketMessage(
        seat.ws,
        JSON.stringify({ type: "reviewSeek", index: 2, seek: 1 }),
      );
      expect(seat.sent[0]).toMatchObject({ type: "reviewState", index: 2 });
      expect((seat.sent[0] as ReviewStateMessage).arrival).not.toBeNull();
    });
  });

  it("is still shown an open match's board on reading it back", async () => {
    const { setup, events } = playFogTurn(false);
    const stub = env.MATCHES.get(env.MATCHES.idFromName(`test-${crypto.randomUUID()}`));
    await runInDurableObject(stub, async (instance) => {
      instance["appendEvent"]({ kind: "setup", payload: setup });
      for (const event of events) instance["appendEvent"]({ kind: "action", payload: event });
      const { ws, sent } = socket(null, "watcher");
      await instance.webSocketMessage(
        ws,
        JSON.stringify({ type: "reviewSeek", index: 3, seek: 1 }),
      );
      const [state] = sent as ReviewStateMessage[];
      // A jump carries the board alone, and no action.
      expect(state?.arrival?.kind).toBe("jump");
      expect(state?.arrival && arrivalBoard(state.arrival).units.length).toBeGreaterThan(0);
    });
  });

  it("is refused the outline and every moment by the review itself", () => {
    // Who acted when, and how long the log is, are what a fogged match keeps
    // from somebody watching: the engine refuses them, not only the host.
    const { setup, events } = playFogTurn();
    const review = new WasmMatchReview(setup, events);
    try {
      expect(review.mayRead(null)).toBe(false);
      expect(review.outline(null)).toBeUndefined();
      for (const index of [0, 2, events.length]) {
        expect(review.seek(events.length, index, null)).toBeUndefined();
      }
      // A seat the match does not have is refused alike, not an error.
      expect(review.mayRead(7)).toBe(false);
      expect(review.outline(7)).toBeUndefined();
      expect(review.seek(events.length, 2, 7)).toBeUndefined();
      expect(review.mayRead(0)).toBe(true);
      expect(review.outline(0)?.boundaries).toHaveLength(events.length + 1);
      expect(review.seek(events.length, 2, 1)).toMatchObject({
        index: 2,
        latestIndex: events.length,
      });
    } finally {
      review.free();
    }
  });

  it("is refused by the review when the host's own check lets the question through", async () => {
    const { setup, events } = playFogTurn();
    const stub = env.MATCHES.get(env.MATCHES.idFromName(`test-${crypto.randomUUID()}`));
    // The host's early answer, which would spare the rebuild, says yes.
    vi.spyOn(WasmMatch.prototype, "showsWatchers").mockReturnValue(true);
    await runInDurableObject(stub, async (instance) => {
      instance["appendEvent"]({ kind: "setup", payload: setup });
      for (const event of events) instance["appendEvent"]({ kind: "action", payload: event });
      const { ws, sent } = socket(null, "watcher");
      for (const question of [
        { type: "reviewOutline" },
        { type: "reviewSeek", index: 2, seek: 1 },
        { type: "reviewSeek", index: null, seek: 1 },
        { type: "reviewSummaries", first: 1, last: 5 },
      ]) {
        await instance.webSocketMessage(ws, JSON.stringify(question));
      }
      const refused = (request: string) => ({ type: "reviewFailed", request, reason: "refused" });
      expect(sent).toEqual([
        refused("reviewOutline"),
        { ...refused("reviewSeek"), seek: 1 },
        { ...refused("reviewSeek"), seek: 1 },
        { type: "reviewSummaries", slotIndex: null, outcome: "withheld" },
      ]);
    });
  });

  it("is answered by the engine's rule on every path, not by the match's settings", async () => {
    // An open match whose engine says it shows watchers nothing: the host
    // has to ask the engine on connecting and on every question of the past,
    // and never decide from the setup's fog flag.
    const { setup, events } = playFogTurn(false);
    const stub = env.MATCHES.get(env.MATCHES.idFromName(`test-${crypto.randomUUID()}`));
    const rule = vi.spyOn(WasmMatch.prototype, "showsWatchers").mockReturnValue(false);
    await runInDurableObject(stub, async (instance) => {
      try {
        const host = readHostSends(instance);
        instance["appendEvent"]({ kind: "setup", payload: setup });
        for (const event of events) instance["appendEvent"]({ kind: "action", payload: event });
        instance["mayWatch"] = async () => true;
        await instance["handleWebSocketUpgrade"](
          new Request("https://awbrn.test/ws"),
          "watcher",
          setup,
        );
        const sent = host.sent();
        expect(sent.find((message) => message.type === "initialBoard")).toMatchObject({
          gameState: null,
        });
        expect(sent).toContainEqual({ type: "spectatorNotice", fogActive: true });

        const rebuild = vi.spyOn(instance as unknown as { loadReview(): unknown }, "loadReview");
        const { ws, sent: answers } = socket(null, "watcher");
        for (const question of [
          { type: "reviewOutline" },
          { type: "reviewSeek", index: 2, seek: 1 },
          { type: "reviewSummaries", first: 1, last: 5 },
        ]) {
          await instance.webSocketMessage(ws, JSON.stringify(question));
        }
        expect(answers).toEqual([
          { type: "reviewFailed", request: "reviewOutline", reason: "refused" },
          { type: "reviewFailed", request: "reviewSeek", reason: "refused", seek: 1 },
          { type: "reviewSummaries", slotIndex: null, outcome: "withheld" },
        ]);
        expect(rebuild).not.toHaveBeenCalled();
        expect(rule).toHaveBeenCalled();
      } finally {
        await closeHost(instance);
      }
    });
  });
});

describe("a match that is not set up yet", () => {
  it("refuses a question about its past as that question, and an order as an error", async () => {
    // The page reads an untied error as its own move refused, and undoes it.
    const stub = env.MATCHES.get(env.MATCHES.idFromName(`test-${crypto.randomUUID()}`));
    await runInDurableObject(stub, async (instance) => {
      const { ws, sent } = socket(0, "someone");
      for (const message of [
        { type: "reviewSeek", index: 1, seek: 1 },
        { type: "reviewOutline" },
        { type: "reviewSummaries", first: 1, last: 2 },
        { type: "endTurn" },
      ]) {
        await instance.webSocketMessage(ws, JSON.stringify(message));
      }
      expect(sent).toEqual([
        { type: "reviewFailed", request: "reviewSeek", reason: "refused", seek: 1 },
        { type: "reviewFailed", request: "reviewOutline", reason: "refused" },
        // A match with no log will not say a run of it, which is no failure.
        { type: "reviewSummaries", slotIndex: 0, outcome: "withheld" },
        { type: "error", message: "match not initialized" },
      ]);
    });
  });
});

describe("what everyone connected is sent of one action", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("is each message written once, and the board sent a watcher once", async () => {
    const setup = fogSetup(false);
    const stub = env.MATCHES.get(env.MATCHES.idFromName(`test-${crypto.randomUUID()}`));
    await runInDurableObject(stub, async (instance) => {
      try {
        const host = readHostSends(instance);
        instance["appendEvent"]({ kind: "setup", payload: setup });
        instance["mayWatch"] = async () => true;
        for (const watcher of ["watcher-1", "watcher-2", "watcher-3"]) {
          await instance["handleWebSocketUpgrade"](
            new Request("https://awbrn.test/ws"),
            watcher,
            setup,
          );
        }
        // Two tabs of the seat on the move.
        for (let tab = 0; tab < 2; tab += 1) {
          await instance["handleWebSocketUpgrade"](
            new Request("https://awbrn.test/ws"),
            "user_os",
            setup,
          );
        }
        host.clear();

        const stringify = vi.spyOn(JSON, "stringify");
        const seat = socket(0, "user_os");
        await instance.webSocketMessage(seat.ws, JSON.stringify({ type: "endTurn" }));
        const written = (type: string) =>
          stringify.mock.calls.filter(
            ([value]) => (value as { type?: unknown } | null)?.type === type,
          ).length;
        expect(written("spectatorState")).toBe(1);
        expect(written("playerUpdate")).toBe(1);

        const sent = host.sent();
        const watched = sent.filter((message) => message.type === "spectatorState");
        expect(watched).toHaveLength(3);
        expect(sent.filter((message) => message.type === "playerUpdate")).toHaveLength(2);
        // The public board goes once, as the action's post-state, beside
        // whose turn it is and where the action sits in the log.
        expect(Object.keys(watched[0]!).sort()).toEqual([
          "activePlayerSlot",
          "boundary",
          "index",
          "phase",
          "players",
          "transition",
          "type",
        ]);
        expect(watched[0]).toMatchObject({
          activePlayerSlot: 1,
          index: 1,
          boundary: { day: 1, actingSlot: 0, activeSlot: 1 },
        });
      } finally {
        await closeHost(instance);
      }
    });
  });
});

/** How many boards a message carries, at any depth. */
function boardsIn(message: unknown): number {
  if (Array.isArray(message)) return message.reduce((sum: number, item) => sum + boardsIn(item), 0);
  if (typeof message !== "object" || message === null) return 0;
  return Object.entries(message).reduce(
    (sum, [key, value]) => sum + (key === "board" ? 1 : 0) + boardsIn(value),
    0,
  );
}

describe("an answer to a seek", () => {
  it.each([
    { fog: true, slotIndex: 0, userId: "user_os" },
    { fog: true, slotIndex: 1, userId: "user_bm" },
    { fog: false, slotIndex: null, userId: "watcher" },
  ])(
    "carries one board, the one it lands on, by every route (fog $fog, seat $slotIndex)",
    async ({ fog, slotIndex, userId }) => {
      const { setup, events } = playFogTurn(fog);
      const latest = events.length;
      // A review of its own, jumped to each moment, says what the board there is.
      const oracle = new WasmMatchReview(setup, events);
      const boardAt = (index: number) => {
        const arrival = oracle.seek(latest, index, slotIndex)?.arrival;
        return arrival ? arrivalBoard(arrival) : null;
      };
      const stub = env.MATCHES.get(env.MATCHES.idFromName(`test-${crypto.randomUUID()}`));
      try {
        await runInDurableObject(stub, async (instance) => {
          instance["appendEvent"]({ kind: "setup", payload: setup });
          for (const event of events) instance["appendEvent"]({ kind: "action", payload: event });
          const reader = socket(slotIndex, userId);
          // Each from where the one before left the reader.
          const routes = [
            ["a jump back", 1, 1, "jump"],
            ["a step forward", 2, 2, "step"],
            ["a step back", 1, 1, "jump"],
            ["back to live by a jump", null, latest, "jump"],
            ["a step back from live", latest - 1, latest - 1, "jump"],
            ["back to live by a step", null, latest, "step"],
          ] as const;
          for (const [seek, [route, asked, index, kind]] of routes.entries()) {
            await instance.webSocketMessage(
              reader.ws,
              JSON.stringify({ type: "reviewSeek", index: asked, seek }),
            );
            const answer = reader.sent.at(-1) as ReviewStateMessage;
            expect(answer, route).toMatchObject({ type: "reviewState", seek, index });
            expect(answer.arrival?.kind, route).toBe(kind);
            expect(Object.keys(answer.arrival ?? {}).sort(), route).toEqual(
              kind === "step" ? ["kind", "transition"] : ["kind", "observation"],
            );
            expect(boardsIn(answer), `${route} sends the board once`).toBe(1);
            expect(answer.arrival && arrivalBoard(answer.arrival), route).toEqual(boardAt(index));
          }
        });
      } finally {
        oracle.free();
      }
    },
  );
});

describe("two people reading the same match back", () => {
  it("each steps on from where they stand, with the action they stepped over", async () => {
    // Both seats read at once. Each one's step is one action on from their
    // own last answer, wherever the other left the review standing.
    const { setup, events } = playFogTurn(false);
    const stub = env.MATCHES.get(env.MATCHES.idFromName(`test-${crypto.randomUUID()}`));
    await runInDurableObject(stub, async (instance) => {
      instance["appendEvent"]({ kind: "setup", payload: setup });
      for (const event of events) instance["appendEvent"]({ kind: "action", payload: event });
      const one = socket(0, "user_os");
      const two = socket(1, "user_bm");
      let asked = 0;
      const seek = async (reader: typeof one, index: number | null) => {
        asked += 1;
        await instance.webSocketMessage(
          reader.ws,
          JSON.stringify({ type: "reviewSeek", index, seek: asked }),
        );
        const answer = reader.sent.at(-1) as ReviewStateMessage;
        // Each answer says back the seek it answers.
        expect(answer.seek).toBe(asked);
        return answer;
      };

      // Each jumps back from the live board to a moment of their own.
      expect(await seek(one, 1)).toMatchObject({ index: 1, arrival: { kind: "jump" } });
      expect(await seek(two, 3)).toMatchObject({ index: 3, arrival: { kind: "jump" } });
      for (const [reader, index] of [
        [one, 2],
        [two, 4],
        [one, 3],
        [two, 5],
      ] as const) {
        const answer = await seek(reader, index);
        expect(answer, `a step to ${index}`).toMatchObject({
          type: "reviewState",
          index,
          arrival: { kind: "step" },
        });
      }

      // Back on the live board, a reader steps from its end again.
      expect(await seek(one, null)).toMatchObject({ index: events.length });
      expect(await seek(one, events.length - 1)).toMatchObject({ arrival: { kind: "jump" } });
      expect(await seek(one, events.length)).toMatchObject({ arrival: { kind: "step" } });
    });
  });
});

describe("the number a seek carries", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("is said back on its answer and on its refusal, only to the socket that asked", async () => {
    const { setup, events } = playFogTurn();
    const stub = env.MATCHES.get(env.MATCHES.idFromName(`test-${crypto.randomUUID()}`));
    await runInDurableObject(stub, async (instance) => {
      try {
        instance["appendEvent"]({ kind: "setup", payload: setup });
        for (const event of events) instance["appendEvent"]({ kind: "action", payload: event });
        // The match lets this watcher in; who may watch is tested apart.
        instance["mayWatch"] = async () => true;
        // Each one a connection the host holds, so an answer it sent to every
        // socket, and not only to the one that asked, is heard.
        for (const userId of ["user_os", "user_bm", "watcher"]) {
          await instance["handleWebSocketUpgrade"](
            new Request("https://awbrn.test/ws"),
            userId,
            setup,
          );
        }
        const host = readHostSends(instance);
        const tab = (userId: string) => {
          const ws = instance["ctx"]
            .getWebSockets()
            .find(
              (open) => (open.deserializeAttachment() as { userId: string }).userId === userId,
            )!;
          return { ws, sent: () => host.sentTo(ws) };
        };
        const seat = tab("user_os");
        const other = tab("user_bm");
        const watcher = tab("watcher");
        await instance.webSocketMessage(
          seat.ws,
          JSON.stringify({ type: "reviewSeek", index: 2, seek: 41 }),
        );
        expect(seat.sent()).toEqual([expect.objectContaining({ type: "reviewState", seek: 41 })]);
        // A fogged match refuses its watcher, and the refusal names the seek too.
        await instance.webSocketMessage(
          watcher.ws,
          JSON.stringify({ type: "reviewSeek", index: 2, seek: 7 }),
        );
        expect(watcher.sent()).toEqual([
          { type: "reviewFailed", request: "reviewSeek", reason: "refused", seek: 7 },
        ]);
        expect(seat.sent()).toEqual([expect.objectContaining({ type: "reviewState", seek: 41 })]);
        // A question that is not a seek says none.
        await instance.webSocketMessage(seat.ws, JSON.stringify({ type: "reviewOutline" }));
        // The outline itself, not a refusal, which carries no seek either.
        const outline = seat.sent();
        expect(outline).toEqual([
          expect.objectContaining({ type: "reviewState", seek: 41 }),
          { type: "reviewOutline", boundaries: expect.any(Array) },
        ]);
        expect(outline[1]).toHaveProperty("boundaries.length", events.length + 1);
        expect(outline[1]).not.toHaveProperty("seek");
        expect(other.sent()).toEqual([]);
      } finally {
        await closeHost(instance);
      }
    });
  });
});

describe("a reader's place in the match's past", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("is the live board's end as it is now, once the reader is back on it", async () => {
    // Back on the live board at 3, the reader is at the end as the match
    // goes on: one action back from a later end is a jump, not a step over an
    // action the board is already past.
    const { setup, events } = playFogTurn(false);
    const stub = env.MATCHES.get(env.MATCHES.idFromName(`test-${crypto.randomUUID()}`));
    await runInDurableObject(stub, async (instance) => {
      instance["appendEvent"]({ kind: "setup", payload: setup });
      for (const event of events.slice(0, 3)) {
        instance["appendEvent"]({ kind: "action", payload: event });
      }
      const reader = socket(0, "user_os");
      const seek = async (index: number | null) => {
        await instance.webSocketMessage(
          reader.ws,
          JSON.stringify({ type: "reviewSeek", index, seek: 1 }),
        );
        return reader.sent.at(-1) as ReviewStateMessage;
      };

      expect(await seek(1)).toMatchObject({ index: 1, arrival: { kind: "jump" } });
      expect(await seek(null)).toMatchObject({ index: 3 });
      for (const event of events.slice(3)) {
        instance["appendEvent"]({ kind: "action", payload: event });
      }
      expect(await seek(4)).toMatchObject({ index: 4, arrival: { kind: "jump" } });
      expect(await seek(5)).toMatchObject({ arrival: { kind: "step" } });
    });
  });

  it("is the live board for a seat handed over in hotseat", async () => {
    // One account holds both seats. Blue Moon's tab reads back to 2, then
    // ends its turn, and the tab becomes Orange Star's on its live board.
    const { events } = playFogTurn(false);
    const base = fogSetup(false);
    const setup = {
      ...base,
      players: [base.players[0]!, { ...base.players[1]!, userId: "user_os" }],
    };
    const stub = env.MATCHES.get(env.MATCHES.idFromName(`test-${crypto.randomUUID()}`));
    vi.spyOn(console, "error").mockImplementation(() => {});
    await runInDurableObject(stub, async (instance) => {
      try {
        instance["appendEvent"]({ kind: "setup", payload: setup });
        for (const event of events.slice(0, 4)) {
          instance["appendEvent"]({ kind: "action", payload: event });
        }
        await instance["handleWebSocketUpgrade"](
          new Request("https://awbrn.test/ws"),
          "user_os",
          setup,
        );
        const [tab] = instance["ctx"].getWebSockets();
        const place = () =>
          tab!.deserializeAttachment() as { slotIndex: number; reviewIndex: unknown };
        expect(place().slotIndex).toBe(1);
        await instance.webSocketMessage(
          tab!,
          JSON.stringify({ type: "reviewSeek", index: 2, seek: 1 }),
        );
        expect(place().reviewIndex).toBe(2);

        await instance.webSocketMessage(tab!, JSON.stringify(events[4]!.command));
        expect(place()).toMatchObject({ slotIndex: 0, reviewIndex: null });
      } finally {
        await closeHost(instance);
      }
    });
  });
});

describe("a page of another build than the site's", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("is told to reload, and sent nothing of the match", async () => {
    const { setup, events } = playFogTurn(false);
    const stub = env.MATCHES.get(env.MATCHES.idFromName(`test-${crypto.randomUUID()}`));
    await runInDurableObject(stub, async (instance) => {
      try {
        instance["appendEvent"]({ kind: "setup", payload: setup });
        for (const event of events) instance["appendEvent"]({ kind: "action", payload: event });
        instance["buildId"] = "build-2";
        const close = vi.spyOn(WebSocket.prototype, "close");
        const send = vi.spyOn(WebSocket.prototype, "send");
        // Told before the match is replayed for it: after a deploy, every
        // open tab is such a page.
        const load = vi.spyOn(instance as unknown as { loadGame(): unknown }, "loadGame");
        // A tab left open across a deploy, and a dev page: accepted, so
        // the page can read why it is closed. One from before builds were
        // named reads no close code, and is refused outright.
        for (const [query, status] of [
          ["?build=build-1", 101],
          ["?build=dev", 101],
          ["", 426],
        ] as const) {
          const response = await instance["handleWebSocketUpgrade"](
            new Request(`https://awbrn.test/ws${query}`),
            "user_os",
            setup,
          );
          expect(response.status, query).toBe(status);
        }
        expect(close.mock.calls).toEqual([
          [SOCKET_STALE, expect.any(String)],
          [SOCKET_STALE, expect.any(String)],
        ]);
        expect(send).not.toHaveBeenCalled();
        expect(load).not.toHaveBeenCalled();
        expect(instance["ctx"].getWebSockets()).toEqual([]);
      } finally {
        await closeHost(instance);
      }
    });
  });

  it("is told to reload when the host wakes on a new build, unless it is of that build", async () => {
    const { setup, events } = playFogTurn(false);
    const stub = env.MATCHES.get(env.MATCHES.idFromName(`test-${crypto.randomUUID()}`));
    await runInDurableObject(stub, async (instance) => {
      try {
        instance["appendEvent"]({ kind: "setup", payload: setup });
        for (const event of events) instance["appendEvent"]({ kind: "action", payload: event });
        const open = async (build: string) => {
          const before = new Set(instance["ctx"].getWebSockets());
          instance["buildId"] = build;
          await instance["handleWebSocketUpgrade"](
            new Request(`https://awbrn.test/ws?build=${build}`),
            "user_os",
            setup,
          );
          return instance["ctx"].getWebSockets().find((ws) => !before.has(ws))!;
        };
        // Kept open while the host slept through a deploy, one from before
        // sockets kept their build, and one of the new build.
        const old = await open("build-1");
        const unnamed = await open("build-1");
        const { buildId: _, ...rest } = unnamed.deserializeAttachment() as { buildId: string };
        unnamed.serializeAttachment(rest);
        const current = await open("build-2");

        const close = vi.spyOn(WebSocket.prototype, "close");
        instance["closeStaleSockets"]();
        expect(close.mock.calls).toEqual([
          [SOCKET_STALE, expect.any(String)],
          [SOCKET_STALE, expect.any(String)],
        ]);
        const closed = close.mock.contexts;
        expect([old, unnamed, current].map((ws) => closed.includes(ws))).toEqual([
          true,
          true,
          false,
        ]);

        // It is asked on waking, before any socket is answered.
        const sweep = vi.spyOn(Object.getPrototypeOf(instance), "closeStaleSockets");
        const Host = instance.constructor as new (...args: unknown[]) => unknown;
        new Host(instance["ctx"], env);
        expect(sweep).toHaveBeenCalledOnce();
      } finally {
        await closeHost(instance);
      }
    });
  });

  it("is told to reload, not answered, when it asks a host of a new build", async () => {
    const { setup, events } = playFogTurn(false);
    const stub = env.MATCHES.get(env.MATCHES.idFromName(`test-${crypto.randomUUID()}`));
    await runInDurableObject(stub, async (instance) => {
      try {
        instance["appendEvent"]({ kind: "setup", payload: setup });
        for (const event of events) instance["appendEvent"]({ kind: "action", payload: event });
        const { ws, sent } = socket(1, "user_os");
        ws.serializeAttachment({ userId: "user_os", slotIndex: 1, buildId: "build-1" });
        const close = vi.fn();
        Object.assign(ws, { close });
        instance["buildId"] = "build-2";

        await instance.webSocketMessage(
          ws,
          JSON.stringify({ type: "reviewSeek", index: 2, seek: 1 }),
        );
        expect(close).toHaveBeenCalledWith(SOCKET_STALE, expect.any(String));
        expect(sent).toEqual([]);
      } finally {
        await closeHost(instance);
      }
    });
  });

  it("is answered on the same build, or by a dev host", async () => {
    const { setup, events } = playFogTurn(false);
    const stub = env.MATCHES.get(env.MATCHES.idFromName(`test-${crypto.randomUUID()}`));
    await runInDurableObject(stub, async (instance) => {
      try {
        const host = readHostSends(instance);
        instance["appendEvent"]({ kind: "setup", payload: setup });
        for (const event of events) instance["appendEvent"]({ kind: "action", payload: event });
        const close = vi.spyOn(WebSocket.prototype, "close");
        for (const [build, query] of [
          ["build-2", "?build=build-2"],
          ["dev", "?build=build-1"],
          ["dev", ""],
        ] as const) {
          host.clear();
          instance["buildId"] = build;
          await instance["handleWebSocketUpgrade"](
            new Request(`https://awbrn.test/ws${query}`),
            "user_os",
            setup,
          );
          expect(
            host.sent().map((message) => message.type),
            `${build} and ${query}`,
          ).toContain("initialBoard");
        }
        expect(close).not.toHaveBeenCalled();
      } finally {
        await closeHost(instance);
      }
    });
  });
});

describe("what one socket may send a match", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  /** A socket the host answers on, which records what it is sent and whether it was closed. */
  function closable(slotIndex: number | null, userId: string) {
    const { ws, sent } = socket(slotIndex, userId);
    const close = vi.fn();
    Object.assign(ws, { close });
    return { ws, sent, close };
  }

  /** A match host with the fog strip played on it, and a clock the test moves. */
  async function host(
    run: (instance: MatchDurableObject, clock: { now: number }) => Promise<void>,
  ) {
    const { setup, events } = playFogTurn(false);
    const stub = env.MATCHES.get(env.MATCHES.idFromName(`test-${crypto.randomUUID()}`));
    await runInDurableObject(stub, async (instance: MatchDurableObject) => {
      try {
        instance["appendEvent"]({ kind: "setup", payload: setup });
        for (const event of events) instance["appendEvent"]({ kind: "action", payload: event });
        const clock = { now: 1_000_000 };
        vi.spyOn(Date, "now").mockImplementation(() => clock.now);
        await run(instance, clock);
      } finally {
        await closeHost(instance);
      }
    });
  }

  const typeOf = (message: unknown) => (message as { type: string }).type;

  it("closes a socket that sends a message longer than any order, without reading it", async () => {
    await host(async (instance) => {
      {
        const parse = vi.spyOn(JSON, "parse");
        const seat = closable(0, "user_os");
        const padded = JSON.stringify({ type: "reviewOutline", pad: "x".repeat(16 * 1024) });
        await instance.webSocketMessage(seat.ws, padded);
        await instance.webSocketMessage(seat.ws, new TextEncoder().encode(padded).buffer);
        expect(seat.close.mock.calls).toEqual([
          [SOCKET_MESSAGE_TOO_BIG, expect.any(String)],
          [SOCKET_MESSAGE_TOO_BIG, expect.any(String)],
        ]);
        expect(parse).not.toHaveBeenCalled();
        expect(seat.sent).toEqual([]);

        // The same question, short, is answered.
        await instance.webSocketMessage(seat.ws, JSON.stringify({ type: "reviewOutline" }));
        expect(seat.sent).toEqual([expect.objectContaining({ type: "reviewOutline" })]);
      }
    });
  });

  it("never closes a page dragging the scrubber, nor refuses it, a seat and three watchers at once", async () => {
    await host(async (instance, clock) => {
      const readers = [
        closable(0, "user_os"),
        closable(null, "watcher-1"),
        closable(null, "watcher-2"),
        closable(null, "watcher-3"),
      ];
      // Ten seconds of a drag as the page paces it: a moment every gap, and
      // a run of the log each time the drag reaches lines it was not told,
      // here every fifth moment.
      for (let n = 0; n < 10_000 / SEEK_GAP_MS; n += 1) {
        for (const reader of readers) {
          await instance.webSocketMessage(
            reader.ws,
            JSON.stringify({ type: "reviewSeek", index: n % 2 === 0 ? 1 : 4, seek: n }),
          );
          if (n % 5 === 0) {
            await instance.webSocketMessage(
              reader.ws,
              JSON.stringify({ type: "reviewSummaries", first: 1, last: 2 }),
            );
          }
        }
        clock.now += SEEK_GAP_MS;
      }
      for (const reader of readers) {
        expect(reader.close).not.toHaveBeenCalled();
        expect(reader.sent.filter((message) => typeOf(message) === "reviewFailed")).toEqual([]);
        expect(
          reader.sent.filter(
            (message) =>
              typeOf(message) === "reviewSummaries" &&
              (message as { outcome: string }).outcome === "failed",
          ),
        ).toEqual([]);
        expect(reader.sent.filter((message) => typeOf(message) === "reviewState")).toHaveLength(
          100,
        );
      }
    });
  });

  it("counts a question padded past any the page asks as an order, and closes a socket that keeps sending them", async () => {
    await host(async (instance) => {
      const watcher = closable(null, "watcher");
      const padded = JSON.stringify({
        type: "reviewSeek",
        index: 1,
        seek: 1,
        pad: "x".repeat(300),
      });
      for (let n = 0; n < 10; n += 1) await instance.webSocketMessage(watcher.ws, padded);
      expect(watcher.close).not.toHaveBeenCalled();
      expect(watcher.sent).toHaveLength(10);
      for (const message of watcher.sent) {
        expect(message).toMatchObject({ type: "reviewFailed", reason: "failed", seek: 1 });
      }
      await instance.webSocketMessage(watcher.ws, padded);
      expect(watcher.close).toHaveBeenCalledWith(SOCKET_TOO_MANY_MESSAGES, expect.any(String));
    });
  });

  it("refuses a page that asks faster than that, rather than closing its socket", async () => {
    await host(async (instance, clock) => {
      const watcher = closable(null, "watcher");
      // Two seconds at sixty a second, as a drag with no gap would ask.
      for (let n = 0; n < 120; n += 1) {
        await instance.webSocketMessage(
          watcher.ws,
          JSON.stringify({ type: "reviewSeek", index: n % 2 === 0 ? 1 : 4, seek: n }),
        );
        clock.now += 1_000 / 60;
      }
      expect(watcher.close).not.toHaveBeenCalled();
      const failed = watcher.sent.filter((message) => typeOf(message) === "reviewFailed");
      expect(failed.length).toBeGreaterThan(0);
      expect(failed[0]).toMatchObject({ reason: "failed", seek: expect.any(Number) });
    });
  });

  it("closes a socket past eighty messages at once, whatever they are", async () => {
    await host(async (instance, clock) => {
      const seat = closable(0, "user_os");
      const outline = JSON.stringify({ type: "reviewOutline" });
      for (let n = 0; n < 80; n += 1) await instance.webSocketMessage(seat.ws, outline);
      expect(seat.close).not.toHaveBeenCalled();
      await instance.webSocketMessage(seat.ws, outline);
      expect(seat.close).toHaveBeenCalledWith(SOCKET_TOO_MANY_MESSAGES, expect.any(String));
      expect(seat.sent).toHaveLength(80);
      // A seat is answered sixty questions at once, as anybody is, and the
      // rest are refused, not closed for.
      expect(seat.sent.filter((message) => typeOf(message) === "reviewOutline")).toHaveLength(60);

      // A second on, forty more are let through.
      clock.now += 1_000;
      seat.close.mockClear();
      for (let n = 0; n < 40; n += 1) await instance.webSocketMessage(seat.ws, outline);
      expect(seat.close).not.toHaveBeenCalled();
      await instance.webSocketMessage(seat.ws, outline);
      expect(seat.close).toHaveBeenCalledWith(SOCKET_TOO_MANY_MESSAGES, expect.any(String));
    });
  });

  it("closes a seat's socket past forty orders at once, and a watcher's past ten", async () => {
    await host(async (instance) => {
      const seat = closable(0, "user_os");
      const watcher = closable(null, "watcher");
      // Orders the engine refuses, and a message that cannot be read: each
      // counts as an order.
      const orders = [JSON.stringify({ type: "bogus" }), "not json"];
      for (let n = 0; n < 10; n += 1) await instance.webSocketMessage(watcher.ws, orders[n % 2]!);
      expect(watcher.close).not.toHaveBeenCalled();
      expect(watcher.sent).toHaveLength(10);
      await instance.webSocketMessage(watcher.ws, orders[0]!);
      expect(watcher.close).toHaveBeenCalledWith(SOCKET_TOO_MANY_MESSAGES, expect.any(String));
      expect(watcher.sent).toHaveLength(10);

      for (let n = 0; n < 40; n += 1) await instance.webSocketMessage(seat.ws, orders[n % 2]!);
      expect(seat.close).not.toHaveBeenCalled();
      await instance.webSocketMessage(seat.ws, orders[0]!);
      expect(seat.close).toHaveBeenCalledWith(SOCKET_TOO_MANY_MESSAGES, expect.any(String));
    });
  });

  it("answers one person sixty questions across their sockets, then refuses them without closing", async () => {
    await host(async (instance, clock) => {
      const tabs = [closable(null, "greedy"), closable(null, "greedy")];
      const other = closable(null, "other");
      const outline = (reader: typeof other) =>
        instance.webSocketMessage(reader.ws, JSON.stringify({ type: "reviewOutline" }));
      const answers = (reader: typeof other) =>
        reader.sent.filter((message) => typeOf(message) === "reviewOutline").length;

      for (let n = 0; n < 35; n += 1) {
        await outline(tabs[0]!);
        await outline(tabs[1]!);
      }
      expect(answers(tabs[0]!) + answers(tabs[1]!)).toBe(60);
      expect(tabs[1]!.sent.at(-1)).toMatchObject({ type: "reviewFailed", reason: "failed" });
      for (const tab of tabs) expect(tab.close).not.toHaveBeenCalled();

      // What they were refused was not taken from what the others watching
      // share: thirty of its ninety are left.
      for (let n = 0; n < 31; n += 1) await outline(other);
      expect(answers(other)).toBe(30);

      // A second on, thirty more.
      clock.now += 1_000;
      for (let n = 0; n < 31; n += 1) await outline(tabs[0]!);
      expect(answers(tabs[0]!) + answers(tabs[1]!)).toBe(90);
    });
  });

  it("refuses watchers' questions past what they share, and still answers a seat's", async () => {
    await host(async (instance, clock) => {
      const first = closable(null, "watcher-1");
      const second = closable(null, "watcher-2");
      const third = closable(null, "watcher-3");
      const seat = closable(0, "user_os");
      const seek = (reader: typeof seat, n: number) =>
        instance.webSocketMessage(
          reader.ws,
          JSON.stringify({ type: "reviewSeek", index: n % 2 === 0 ? 1 : 4, seek: n }),
        );
      const summaries = (reader: typeof seat) =>
        instance.webSocketMessage(
          reader.ws,
          JSON.stringify({ type: "reviewSummaries", first: 1, last: 2 }),
        );
      const answered = (reader: typeof seat) =>
        reader.sent.filter((message) => typeOf(message) === "reviewState").length;
      const failedRuns = (reader: typeof seat) =>
        reader.sent.filter(
          (message) =>
            typeOf(message) === "reviewSummaries" &&
            (message as { outcome: string }).outcome === "failed",
        ).length;

      for (let n = 0; n < 45; n += 1) {
        await seek(first, n);
        await seek(second, n);
      }
      expect([answered(first), answered(second)]).toEqual([45, 45]);

      // Ninety moments between them is all watchers share: a third, who has
      // asked nothing, is refused, named by its seek, so the page is not
      // left waiting.
      await seek(third, 99);
      expect(third.sent.at(-1)).toEqual({
        type: "reviewFailed",
        request: "reviewSeek",
        reason: "failed",
        detail: expect.any(String),
        seek: 99,
      });

      // Runs of the log have a budget of their own: twelve between them.
      for (let n = 0; n < 12; n += 1) await summaries(n % 2 === 0 ? first : third);
      expect(failedRuns(first) + failedRuns(third)).toBe(0);
      await summaries(third);
      expect(third.sent.at(-1)).toEqual({
        type: "reviewSummaries",
        slotIndex: null,
        outcome: "failed",
      });
      for (const reader of [first, second, third]) expect(reader.close).not.toHaveBeenCalled();

      // A seat's questions are not counted against either.
      await seek(seat, 7);
      expect(seat.sent.at(-1)).toMatchObject({ type: "reviewState", seek: 7 });
      await summaries(seat);
      expect(seat.sent.at(-1)).toMatchObject({ type: "reviewSummaries", outcome: "said" });

      // They fill again as time goes on.
      clock.now += 200;
      await seek(third, 8);
      expect(third.sent.at(-1)).toMatchObject({ type: "reviewState", seek: 8 });
      await summaries(third);
      expect(third.sent.at(-1)).not.toMatchObject({ outcome: "failed" });
    });
  });
});

describe("how many watchers a match keeps", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("refuses a watcher past a hundred, and never a seat", async () => {
    const { setup, events } = playFogTurn(false);
    const stub = env.MATCHES.get(env.MATCHES.idFromName(`test-${crypto.randomUUID()}`));
    await runInDurableObject(stub, async (instance, state) => {
      try {
        instance["appendEvent"]({ kind: "setup", payload: setup });
        for (const event of events) instance["appendEvent"]({ kind: "action", payload: event });
        // The match lets these watchers in; who may watch is tested apart.
        instance["mayWatch"] = async () => true;
        const held = (userId: string, slotIndex: number | null) => ({
          close: vi.fn(),
          send: vi.fn(),
          deserializeAttachment: () => ({ userId, slotIndex, openedAt: 1, buildId: "dev" }),
        });
        // A seat's sockets are not watchers'.
        const seats = [held("user_os", 0), held("user_bm", 1)];
        const watchers = Array.from({ length: 99 }, (_, n) => held(`watcher-${n}`, null));
        const open = [...seats, ...watchers];
        vi.spyOn(state, "getWebSockets").mockImplementation(() => open as unknown as WebSocket[]);
        const upgrade = (userId: string) =>
          instance["handleWebSocketUpgrade"](new Request("https://awbrn.test/ws"), userId, setup);

        expect((await upgrade("watcher-99")).status).toBe(101);
        open.push(held("watcher-99", null));

        const full = await upgrade("watcher-100");
        expect(full.status).toBe(503);
        expect(full.headers.get("Retry-After")).not.toBeNull();
        // The page waits and tries again; nothing on the match was closed for it.
        for (const ws of open) expect(ws.close).not.toHaveBeenCalled();

        // A seat is let in however many are watching.
        expect((await upgrade("user_bm")).status).toBe(101);

        // As a watcher leaves, another is let in.
        open.pop();
        expect((await upgrade("watcher-100")).status).toBe(101);
      } finally {
        vi.restoreAllMocks();
        await closeHost(instance);
      }
    });
  });

  it("keeps two sockets for each watcher, and lets one reloading a full match take their own place back", async () => {
    const { setup, events } = playFogTurn(false);
    const stub = env.MATCHES.get(env.MATCHES.idFromName(`test-${crypto.randomUUID()}`));
    await runInDurableObject(stub, async (instance, state) => {
      try {
        instance["appendEvent"]({ kind: "setup", payload: setup });
        for (const event of events) instance["appendEvent"]({ kind: "action", payload: event });
        instance["mayWatch"] = async () => true;
        const held = (userId: string, openedAt: number) => ({
          close: vi.fn(),
          send: vi.fn(),
          deserializeAttachment: () => ({ userId, slotIndex: null, openedAt, buildId: "dev" }),
        });
        // A full match: 98 others, and two tabs of one watcher.
        const mine = [held("mine", 1), held("mine", 2)];
        const others = Array.from({ length: 98 }, (_, n) => held(`watcher-${n}`, 1));
        const open = [...others, ...mine];
        vi.spyOn(state, "getWebSockets").mockImplementation(() => open as unknown as WebSocket[]);
        const upgrade = (userId: string) =>
          instance["handleWebSocketUpgrade"](new Request("https://awbrn.test/ws"), userId, setup);

        expect((await upgrade("newcomer")).status).toBe(503);
        // A third tab of theirs is let in, and closes their first.
        expect((await upgrade("mine")).status).toBe(101);
        expect(mine[0]!.close).toHaveBeenCalledWith(MATCH_SOCKET_SUPERSEDED, expect.any(String));
        expect(mine[1]!.close).not.toHaveBeenCalled();
        for (const ws of others) expect(ws.close).not.toHaveBeenCalled();

        // One of their two on a match with room, and a second is kept beside it.
        open.splice(0, open.length, mine[1]!);
        mine[1]!.close.mockClear();
        expect((await upgrade("mine")).status).toBe(101);
        expect(mine[1]!.close).not.toHaveBeenCalled();
      } finally {
        vi.restoreAllMocks();
        await closeHost(instance);
      }
    });
  });
});
