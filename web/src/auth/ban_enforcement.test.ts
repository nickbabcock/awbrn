import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { startDurableObjectBeforeTests } from "../../test/durable_objects.ts";
import { closeHost, fogSetup, readHostSends } from "../../test/match_host_fixture.ts";
import { headersOf, signedIn, signInAgain, type SignedInSession } from "../../test/signed_in.ts";
import { getMatchStub, matchDurableObjectName } from "#/matches/match_service.ts";
import { readMatchPage } from "#/matches/matches.server.ts";
import { CLOSED_LOBBY_NAME } from "#/matches/match_visibility.ts";
import type { MatchSetup } from "#/matches/schemas.ts";
import { getPlayerStub, playerDurableObjectName } from "#/players/player_service.ts";
import { resolveSignedIn } from "./actor.server.ts";
import { getAuth, getRequestSession } from "./auth.server.ts";
import { SOCKET_SESSION_ENDED } from "./socket_session.ts";

function seconds(date: Date): number {
  return Math.floor(date.getTime() / 1000);
}

/** A 13-character id of the shape the site hands out. */
function matchId(): string {
  return `m${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`;
}

interface AdminApi {
  banUser(input: {
    body: { userId: string; banReason?: string };
    headers: Headers;
  }): Promise<unknown>;
  revokeUserSessions(input: { body: { userId: string }; headers: Headers }): Promise<unknown>;
}

function adminApi(): AdminApi {
  return getAuth().api as unknown as AdminApi;
}

function signOut(session: SignedInSession): Promise<unknown> {
  return (
    getAuth().api as unknown as { signOut(input: { headers: Headers }): Promise<unknown> }
  ).signOut({ headers: headersOf(session) });
}

/** A match row, its map, and the people seated in it, slot by slot. */
async function insertMatch(options: {
  creatorUserId: string;
  phase: string;
  seats: string[];
  ranked?: boolean;
}): Promise<string> {
  const id = matchId();
  const now = seconds(new Date());
  const mapId = id.slice(0, 12);
  const settings = JSON.stringify({
    fogEnabled: false,
    startingFunds: 1000,
    hotseatEnabled: false,
    bannedCoIds: [],
    clock: { initialMs: 604_800_000, incrementMs: 172_800_000, maxBankMs: 604_800_000 },
  });
  await env.DB.batch([
    env.DB.prepare(
      "INSERT OR IGNORE INTO seasons (number, startsAt, endsAt) VALUES (1, ?, ?)",
    ).bind(now - 3600, now + 86_400 * 30),
    env.DB.prepare(
      "INSERT INTO maps (id, name, author, currentRevision, createdAt, updatedAt) VALUES (?, 'Amber Valley', 'AWBW', 1, ?, ?)",
    ).bind(mapId, now, now),
    env.DB.prepare(`
      INSERT INTO map_revisions
        (mapId, revision, contentHash, width, height, playerCount, propertySignature, unitSignature, createdAt)
      VALUES (?, 1, 'hash', 20, 20, 2, 'p', 'u', ?)
    `).bind(mapId, now),
    env.DB.prepare(`
      INSERT INTO matches
        (id, name, phase, creatorUserId, mapId, mapRevision, maxPlayers, isPrivate, joinSlug, settings,
         createdAt, updatedAt, pool, season)
      VALUES (?, 'Sand Island', ?, ?, ?, 1, 2, 0, NULL, ?, ?, ?, ?, ?)
    `).bind(
      id,
      options.phase,
      options.creatorUserId,
      mapId,
      settings,
      now,
      now,
      options.ranked ? "async" : null,
      options.ranked ? 1 : null,
    ),
    ...options.seats.map((userId, slotIndex) =>
      env.DB.prepare(`
        INSERT INTO match_participants (matchId, userId, slotIndex, factionId, ready, joinedAt, updatedAt)
        VALUES (?, ?, ?, ?, 0, ?, ?)
      `).bind(id, userId, slotIndex, slotIndex + 1, now, now),
    ),
  ]);
  return id;
}

/** The match's durable object, typed as the tests reach into it. */
function matchObject(id: string) {
  return env.MATCHES.get(env.MATCHES.idFromName(matchDurableObjectName(id)));
}

/** An active match whose durable object holds its board, seated by these two. */
async function activeMatch(seats: [string, string]): Promise<string> {
  const id = await insertMatch({ creatorUserId: seats[0], phase: "active", seats });
  const board = fogSetup(false);
  const setup: MatchSetup = {
    ...board,
    matchId: id,
    creatorUserId: seats[0],
    players: board.players.map((player, slot) => ({ ...player, userId: seats[slot]! })),
  };
  await runInDurableObject(matchObject(id), (instance) => {
    instance["appendEvent"]({ kind: "setup", payload: setup });
  });
  return id;
}

async function stopMatch(id: string): Promise<void> {
  await runInDurableObject(matchObject(id), (instance) => closeHost(instance));
}

/** The page's end of a socket, and the close code it hears, if it hears one. */
interface OpenSocket {
  ws: WebSocket;
  closed: Promise<number>;
  closedCode: () => number | null;
}

function pageEnd(response: Response): OpenSocket {
  expect(response.status).toBe(101);
  const ws = response.webSocket!;
  ws.accept();
  let code: number | null = null;
  const closed = new Promise<number>((resolve) => {
    ws.addEventListener("close", (event) => {
      code = event.code;
      resolve(event.code);
    });
  });
  return { ws, closed, closedCode: () => code };
}

function playerUpgrade(session: SignedInSession): Promise<Response> {
  return getPlayerStub(session.userId).fetch(
    new Request("https://awbrn.test/api/player/ws", {
      headers: { Upgrade: "websocket", cookie: session.cookie },
    }),
  );
}

function matchUpgrade(id: string, session: SignedInSession): Promise<Response> {
  return getMatchStub(id).fetch(
    new Request(`https://awbrn.test/api/matches/${id}/ws`, {
      headers: { Upgrade: "websocket", cookie: session.cookie },
    }),
  );
}

/** Long enough for a close sent alongside another to have arrived as well. */
function settle(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 50));
}

startDurableObjectBeforeTests(env.MATCHES);

describe("the session a write or a socket is checked against", () => {
  it("is refused once signed out, though the cookie's cached copy still vouches for it", async () => {
    const viewer = await signedIn();
    const request = new Request("https://awbrn.test/", { headers: headersOf(viewer) });
    expect((await resolveSignedIn(request))?.session.session.id).toBe(viewer.sessionId);

    const auth = await getAuth().$context;
    await auth.internalAdapter.deleteSession(viewer.token);

    expect(await getRequestSession(request)).not.toBeNull();
    expect(await resolveSignedIn(request)).toBeNull();
  });

  it("is refused while a ban holds, before the ban has ended any session, and allowed once it ends", async () => {
    const viewer = await signedIn();
    const request = new Request("https://awbrn.test/", { headers: headersOf(viewer) });

    await env.DB.prepare("UPDATE user SET banned = 1, banExpires = NULL WHERE id = ?")
      .bind(viewer.userId)
      .run();
    expect(await getRequestSession(request)).not.toBeNull();
    expect(await resolveSignedIn(request)).toBeNull();

    await env.DB.prepare("UPDATE user SET banExpires = ? WHERE id = ?")
      .bind(seconds(new Date()) - 60, viewer.userId)
      .run();
    expect((await resolveSignedIn(request))?.actor.userId).toBe(viewer.userId);
  });

  it("reads the role as it stands, not as the cookie cached it", async () => {
    const former = await signedIn("moderator");
    await env.DB.prepare("UPDATE user SET role = 'user' WHERE id = ?").bind(former.userId).run();
    const request = new Request("https://awbrn.test/", { headers: headersOf(former) });
    expect(((await getRequestSession(request)) as { user: { role?: string } }).user.role).toBe(
      "moderator",
    );
    expect((await resolveSignedIn(request))?.actor.role).toBe("user");
  });
});

describe("the plugin's own writes", () => {
  it("refuse a banned user and a signed-out session, though the cookie still vouches for them", async () => {
    const [banned, signedOut, active] = await Promise.all([signedIn(), signedIn(), signedIn()]);
    await env.DB.prepare("UPDATE user SET banned = 1 WHERE id = ?").bind(banned.userId).run();
    const auth = await getAuth().$context;
    await auth.internalAdapter.deleteSession(signedOut.token);
    const rename = (session: SignedInSession) =>
      (
        getAuth().api as unknown as {
          updateUser(input: { body: { name: string }; headers: Headers }): Promise<unknown>;
        }
      ).updateUser({ body: { name: "Renamed" }, headers: headersOf(session) });

    await expect(rename(banned)).rejects.toThrow();
    await expect(rename(signedOut)).rejects.toThrow();
    await expect(rename(active)).resolves.toBeDefined();
    const names = await env.DB.prepare("SELECT id, name FROM user WHERE id IN (?, ?, ?)")
      .bind(banned.userId, signedOut.userId, active.userId)
      .all<{ id: string; name: string }>();
    expect(Object.fromEntries(names.results.map((row) => [row.id, row.name]))).toEqual({
      [banned.userId]: "Signed In",
      [signedOut.userId]: "Signed In",
      [active.userId]: "Renamed",
    });
  });
});

describe("a socket's door", () => {
  it("is shut to a banned user whose session the cookie still vouches for", async () => {
    const [player, opponent] = await Promise.all([signedIn(), signedIn()]);
    const id = await activeMatch([player.userId, opponent.userId]);
    try {
      await env.DB.prepare("UPDATE user SET banned = 1 WHERE id = ?").bind(player.userId).run();
      expect((await playerUpgrade(player)).status).toBe(401);
      expect((await matchUpgrade(id, player)).status).toBe(401);
      // The opponent is let in as before.
      pageEnd(await matchUpgrade(id, opponent)).ws.close();
    } finally {
      await stopMatch(id);
    }
  });

  it("is shut to a session that was signed out, though the cookie still vouches for it", async () => {
    const [player, opponent] = await Promise.all([signedIn(), signedIn()]);
    const id = await activeMatch([player.userId, opponent.userId]);
    try {
      const auth = await getAuth().$context;
      await auth.internalAdapter.deleteSession(player.token);
      expect((await playerUpgrade(player)).status).toBe(401);
      expect((await matchUpgrade(id, player)).status).toBe(401);
    } finally {
      await stopMatch(id);
    }
  });
});

describe("ending a session", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("closes the sockets opened under it on signing out, and leaves the user's other sessions' open", async () => {
    const [player, opponent] = await Promise.all([signedIn(), signedIn()]);
    const elsewhere = await signInAgain(player.userId);
    const id = await activeMatch([player.userId, opponent.userId]);
    try {
      const here = {
        player: pageEnd(await playerUpgrade(player)),
        match: pageEnd(await matchUpgrade(id, player)),
      };
      const there = {
        player: pageEnd(await playerUpgrade(elsewhere)),
        match: pageEnd(await matchUpgrade(id, elsewhere)),
      };
      const theirs = pageEnd(await matchUpgrade(id, opponent));

      await signOut(player);

      expect(await here.player.closed).toBe(SOCKET_SESSION_ENDED);
      expect(await here.match.closed).toBe(SOCKET_SESSION_ENDED);
      await settle();
      expect(there.player.closedCode()).toBeNull();
      expect(there.match.closedCode()).toBeNull();
      expect(theirs.closedCode()).toBeNull();
    } finally {
      await stopMatch(id);
    }
  });

  it("still finds a player socket by its session after the tab says it is hidden", async () => {
    const player = await signedIn();
    const elsewhere = await signInAgain(player.userId);
    const here = pageEnd(await playerUpgrade(player));
    const there = pageEnd(await playerUpgrade(elsewhere));
    // Rewriting the attachment for visibility must keep the session on it,
    // or ending any one session would close every tab, and none would lapse.
    here.ws.send(JSON.stringify({ type: "visibility", visible: false }));
    there.ws.send(JSON.stringify({ type: "visibility", visible: false }));
    await settle();

    await signOut(player);

    expect(await here.closed).toBe(SOCKET_SESSION_ENDED);
    await settle();
    expect(there.closedCode()).toBeNull();
    there.ws.close();
  });

  it("closes a banned user's sockets as each session is revoked when the ban's own close failed", async () => {
    const [moderator, banned, rival] = await Promise.all([
      signedIn("admin"),
      signedIn(),
      signedIn(),
    ]);
    const elsewhere = await signInAgain(banned.userId);
    const id = await activeMatch([banned.userId, rival.userId]);
    try {
      const sockets = [
        pageEnd(await matchUpgrade(id, banned)),
        pageEnd(await matchUpgrade(id, elsewhere)),
      ];
      const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
      // The match cannot be reached the first time, which is the ban's close.
      vi.spyOn(env.MATCHES, "get").mockImplementationOnce(
        () =>
          ({
            closeSessionSockets: () => Promise.reject(new Error("the match is away")),
          }) as never,
      );

      await adminApi().banUser({
        body: { userId: banned.userId, banReason: "abuse" },
        headers: headersOf(moderator),
      });

      expect(logged).toHaveBeenCalled();
      expect(await Promise.all(sockets.map((socket) => socket.closed))).toEqual([
        SOCKET_SESSION_ENDED,
        SOCKET_SESSION_ENDED,
      ]);
    } finally {
      await stopMatch(id);
    }
  });

  it("still revokes every session of a ban, and closes what it can reach, when a step fails", async () => {
    // A failure thrown out of either hook would stop the ban part-way: the
    // user's row is written before the sessions are revoked, and the sessions
    // are ended one by one, each running the hook in turn.
    const [moderator, banned, rival] = await Promise.all([
      signedIn("admin"),
      signedIn(),
      signedIn(),
    ]);
    const elsewhere = await signInAgain(banned.userId);
    const id = await activeMatch([banned.userId, rival.userId]);
    try {
      const sockets = [
        pageEnd(await matchUpgrade(id, banned)),
        pageEnd(await matchUpgrade(id, elsewhere)),
      ];
      const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
      // The player's object cannot be reached, nor can the lobbies and seeks
      // be written.
      vi.spyOn(env.PLAYERS, "getByName").mockReturnValue({
        closeSessionSockets: () => Promise.reject(new Error("the object is away")),
      } as never);
      vi.spyOn(env.DB, "batch").mockRejectedValue(new Error("the database is away"));

      await adminApi().banUser({
        body: { userId: banned.userId, banReason: "abuse" },
        headers: headersOf(moderator),
      });
      vi.mocked(env.DB.batch).mockRestore();

      expect(logged).toHaveBeenCalled();
      for (const session of [banned, elsewhere]) {
        const request = new Request("https://awbrn.test/", { headers: headersOf(session) });
        expect(await resolveSignedIn(request)).toBeNull();
      }
      // The match could still be reached, so both sessions' sockets on it closed.
      expect(await Promise.all(sockets.map((socket) => socket.closed))).toEqual([
        SOCKET_SESSION_ENDED,
        SOCKET_SESSION_ENDED,
      ]);
    } finally {
      await stopMatch(id);
    }
  });
});

describe("a ban", () => {
  it("closes every socket the user holds, withdraws them from ranked, and closes their lobbies", async () => {
    const [moderator, banned, rival] = await Promise.all([
      signedIn("admin"),
      signedIn(),
      signedIn(),
    ]);
    const elsewhere = await signInAgain(banned.userId);
    const now = seconds(new Date());

    const ownLobby = await insertMatch({
      creatorUserId: banned.userId,
      phase: "lobby",
      seats: [banned.userId, rival.userId],
    });
    const rivalsLobby = await insertMatch({
      creatorUserId: rival.userId,
      phase: "lobby",
      seats: [rival.userId, banned.userId],
    });
    const [first, second] = [banned.userId, rival.userId].sort();
    const pending = await insertMatch({
      creatorUserId: first!,
      phase: "pending",
      seats: [first!, second!],
      ranked: true,
    });
    await env.DB.batch([
      env.DB.prepare(
        "INSERT INTO seeks (userId, pool, generation, maxActiveMatches, createdAt) VALUES (?, 'async', 'g1', 3, ?)",
      ).bind(banned.userId, now),
      env.DB.prepare(
        "INSERT INTO seeks (userId, pool, generation, maxActiveMatches, createdAt) VALUES (?, 'async', 'g2', 3, ?)",
      ).bind(rival.userId, now),
      env.DB.prepare(`
        INSERT INTO pairings
          (id, matchId, pool, season, userOneId, userTwoId, userOneSeekGeneration, userTwoSeekGeneration,
           status, createdAt, deadlineAt)
        VALUES (?, ?, 'async', 1, ?, ?, 'g', 'g', 'pending', ?, ?)
      `).bind(`p-${pending}`, pending, first, second, now, now + 86_400),
    ]);
    const active = await activeMatch([banned.userId, rival.userId]);

    try {
      const sockets = [
        pageEnd(await playerUpgrade(banned)),
        pageEnd(await playerUpgrade(elsewhere)),
        pageEnd(await matchUpgrade(active, banned)),
        pageEnd(await matchUpgrade(active, elsewhere)),
      ];
      const rivals = pageEnd(await matchUpgrade(active, rival));

      const playerObjects = vi.spyOn(env.PLAYERS, "getByName");
      await adminApi().banUser({
        body: { userId: banned.userId, banReason: "abuse" },
        headers: headersOf(moderator),
      });
      // Once for the ban, not once more for each session it then revokes.
      expect(playerObjects).toHaveBeenCalledTimes(1);
      playerObjects.mockRestore();

      expect(await Promise.all(sockets.map((socket) => socket.closed))).toEqual(
        sockets.map(() => SOCKET_SESSION_ENDED),
      );
      await settle();
      expect(rivals.closedCode()).toBeNull();
      // The door stays shut to the cookies the user still holds.
      expect((await playerUpgrade(banned)).status).toBe(401);
      expect((await matchUpgrade(active, elsewhere)).status).toBe(401);

      const seeks = await env.DB.prepare("SELECT userId FROM seeks ORDER BY userId").all();
      expect(seeks.results).toEqual([{ userId: rival.userId }]);

      const phase = (id: string) =>
        env.DB.prepare("SELECT phase FROM matches WHERE id = ?").bind(id).first<string>("phase");
      const seats = async (id: string) =>
        (
          await env.DB.prepare(
            "SELECT userId FROM match_participants WHERE matchId = ? ORDER BY slotIndex",
          )
            .bind(id)
            .all<{ userId: string }>()
        ).results.map((row) => row.userId);

      expect(await phase(ownLobby)).toBe("cancelled");
      // It reads as any closed lobby does, its name kept from everyone but staff.
      const page = await readMatchPage(ownLobby, rival.userId, null, null);
      expect(page.name).toBe(CLOSED_LOBBY_NAME);
      // The rival's lobby stays open, with the banned user's seat given up.
      expect(await phase(rivalsLobby)).toBe("lobby");
      expect(await seats(rivalsLobby)).toEqual([rival.userId]);
      // The pairing is closed now rather than holding the rival for a day.
      expect(await phase(pending)).toBe("cancelled");
      expect(
        await env.DB.prepare("SELECT status FROM pairings WHERE matchId = ?")
          .bind(pending)
          .first<string>("status"),
      ).toBe("refused");
      expect(
        await env.DB.prepare("SELECT 1 AS voided FROM match_voids WHERE matchId = ?")
          .bind(pending)
          .first<number>("voided"),
      ).toBe(1);
      // A match under way is left to the clock.
      expect(await phase(active)).toBe("active");
    } finally {
      await stopMatch(active);
    }
  });

  it("leaves a user who is only renamed where they were", async () => {
    const player = await signedIn();
    const lobby = await insertMatch({
      creatorUserId: player.userId,
      phase: "lobby",
      seats: [player.userId],
    });
    await env.DB.prepare(
      "INSERT INTO seeks (userId, pool, generation, maxActiveMatches, createdAt) VALUES (?, 'async', 'g', 3, ?)",
    )
      .bind(player.userId, seconds(new Date()))
      .run();

    const auth = await getAuth().$context;
    await auth.internalAdapter.updateUser(player.userId, { name: "Renamed" });

    expect(
      await env.DB.prepare("SELECT COUNT(*) AS n FROM seeks WHERE userId = ?")
        .bind(player.userId)
        .first<number>("n"),
    ).toBe(1);
    expect(
      await env.DB.prepare("SELECT phase FROM matches WHERE id = ?")
        .bind(lobby)
        .first<string>("phase"),
    ).toBe("lobby");
  });
});

describe("a socket whose session ran out", () => {
  it("is closed when it next speaks, and its order is not played", async () => {
    await runInDurableObject(matchObject(matchId()), async (instance, state) => {
      const board = fogSetup(false);
      instance["appendEvent"]({ kind: "setup", payload: board });
      try {
        const response: Response = await instance["handleWebSocketUpgrade"](
          new Request("https://awbrn.test/ws"),
          "user_os",
          board,
          { sessionId: "s1", sessionExpiresAt: Date.now() - 1 },
        );
        expect(response.status).toBe(101);
        const [server] = state.getWebSockets();
        const close = vi.spyOn(server!, "close");
        const host = readHostSends(instance);

        await instance.webSocketMessage(server!, JSON.stringify({ type: "endTurn" }));

        // The page is told the order was refused, so it does not count it as
        // played, though the session may only have slid on past the expiry
        // the socket kept.
        expect(host.sentTo(server!)).toEqual([{ type: "error", message: "your session ended" }]);
        expect(close).toHaveBeenCalledWith(SOCKET_SESSION_ENDED, expect.any(String));
        expect(instance["readActionEvents"]()).toEqual([]);
      } finally {
        await closeHost(instance);
      }
    });
  });

  it("is told nothing more by the player's object, and closed", async () => {
    const stub = env.PLAYERS.getByName(playerDurableObjectName(`test-${crypto.randomUUID()}`));
    await runInDurableObject(stub, async (instance, state) => {
      const socket = (sessionExpiresAt: number) => ({
        close: vi.fn(),
        send: vi.fn(),
        deserializeAttachment: () => ({ visible: true, sessionId: "s", sessionExpiresAt }),
      });
      const lapsed = socket(Date.now() - 1);
      const current = socket(Date.now() + 60_000);
      vi.spyOn(state, "getWebSockets").mockReturnValue([lapsed, current] as unknown as WebSocket[]);

      await instance.notify({ type: "turnEnded", matchId: "m1" });
      // A lapsed tab is not one the player reads, so it holds back no push.
      vi.mocked(state.getWebSockets).mockReturnValue([lapsed] as unknown as WebSocket[]);
      expect(instance["hasVisibleTab"]()).toBe(false);

      expect(lapsed.send).not.toHaveBeenCalled();
      expect(lapsed.close).toHaveBeenCalledWith(SOCKET_SESSION_ENDED, expect.any(String));
      expect(current.send).toHaveBeenCalled();
      expect(current.close).not.toHaveBeenCalled();
    });
  });
});

describe("a match socket that only listens", () => {
  it("is closed rather than told, once its session has run out", async () => {
    await runInDurableObject(matchObject(matchId()), (instance, state) => {
      const socket = (sessionExpiresAt: number) => ({
        close: vi.fn(),
        send: vi.fn(),
        deserializeAttachment: () => ({
          userId: "u",
          slotIndex: 0,
          sessionId: "s",
          sessionExpiresAt,
        }),
      });
      const lapsed = socket(Date.now() - 1);
      const current = socket(Date.now() + 60_000);
      vi.spyOn(state, "getWebSockets").mockReturnValue([lapsed, current] as unknown as WebSocket[]);

      instance["broadcastMatchOver"]({} as never);

      expect(lapsed.send).not.toHaveBeenCalled();
      expect(lapsed.close).toHaveBeenCalledWith(SOCKET_SESSION_ENDED, expect.any(String));
      expect(current.send).toHaveBeenCalled();
    });
  });
});

describe("an upgrade that a session's end lands in the middle of", () => {
  it("is refused by the match when the session ended before the socket was accepted", async () => {
    await runInDurableObject(matchObject(matchId()), async (instance) => {
      const board = fogSetup(false);
      instance["appendEvent"]({ kind: "setup", payload: board });
      try {
        // The end arrives while the upgrade waits, before it accepts.
        instance.closeSessionSockets("user_os", ["ended"]);
        const open = (sessionId: string) =>
          instance["handleWebSocketUpgrade"](
            new Request("https://awbrn.test/ws"),
            "user_os",
            board,
            {
              sessionId,
              sessionExpiresAt: Date.now() + 60_000,
            },
          );
        expect((await open("ended")).status).toBe(401);
        expect((await open("other")).status).toBe(101);
      } finally {
        await closeHost(instance);
      }
    });
  });

  it("is refused by the player's object when the session ended before the socket was accepted", async () => {
    const player = await signedIn();
    const elsewhere = await signInAgain(player.userId);
    await runInDurableObject(
      env.PLAYERS.getByName(playerDurableObjectName(player.userId)),
      async (instance) => {
        // The session row is still there, so the read passes; the end landed
        // while the upgrade waited on the limiter.
        instance.closeSessionSockets([player.sessionId]);
        const upgrade = (session: SignedInSession) =>
          instance.fetch(
            new Request("https://awbrn.test/api/player/ws", {
              headers: { Upgrade: "websocket", cookie: session.cookie },
            }),
          );
        expect((await upgrade(player)).status).toBe(401);
        const accepted = await upgrade(elsewhere);
        expect(accepted.status).toBe(101);
        accepted.webSocket!.accept();
        accepted.webSocket!.close();
      },
    );
  });
});

describe("which of a match's sockets a session's end closes", () => {
  it("closes the user's sockets from that session, and ones from before sockets kept one", async () => {
    await runInDurableObject(matchObject(matchId()), (instance, state) => {
      const socket = (userId: string, sessionId: string | null) => ({
        userId,
        sessionId,
        close: vi.fn(),
        deserializeAttachment: () => ({ userId, slotIndex: 0, openedAt: 0, sessionId }),
      });
      const open = [
        socket("mine", "ended"),
        socket("mine", "other"),
        socket("mine", null),
        socket("theirs", "ended"),
        socket("theirs", null),
      ];
      vi.spyOn(state, "getWebSockets").mockReturnValue(open as unknown as WebSocket[]);

      expect(instance.closeSessionSockets("mine", ["ended"])).toBe(2);

      expect(
        open.filter((ws) => ws.close.mock.calls.length > 0).map((ws) => [ws.userId, ws.sessionId]),
      ).toEqual([
        ["mine", "ended"],
        ["mine", null],
      ]);
    });
  });
});
