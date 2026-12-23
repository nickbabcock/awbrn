import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { startDurableObjectBeforeTests } from "../../test/durable_objects.ts";
import { closeHost, fogSetup } from "../../test/match_host_fixture.ts";
import { insertMatchRow } from "../../test/match_row.ts";
import {
  expectSignedOut,
  headersOf,
  signedIn,
  signInAgain,
  type SignedInSession,
} from "../../test/signed_in.ts";
import { getMatchStub, matchDurableObjectName } from "#/matches/match_service.ts";
import { readMatchPage } from "#/matches/matches.server.ts";
import { MatchmakerDurableObject } from "#/matchmaking/matchmaker_durable_object.ts";
import { CLOSED_LOBBY_NAME } from "#/matches/match_visibility.ts";
import type { MatchPhase, MatchSetup } from "#/matches/schemas.ts";
import { getPlayerStub, playerDurableObjectName } from "#/players/player_service.ts";
import { resolveSignedIn } from "./actor.server.ts";
import { getAuth, getRequestSession } from "./auth.server.ts";
import { withdrawBannedUser } from "./ban_enforcement.server.ts";
import { SOCKET_SESSION_ENDED } from "./socket_session.ts";

const seconds = () => Math.floor(Date.now() / 1000);

interface AuthApi {
  banUser(input: { body: { userId: string }; headers: Headers }): Promise<unknown>;
  signOut(input: { headers: Headers }): Promise<unknown>;
  updateUser(input: { body: { name: string }; headers: Headers }): Promise<unknown>;
}

const authApi = () => getAuth().api as unknown as AuthApi;

const requestOf = (session: SignedInSession) =>
  new Request("https://awbrn.test/", { headers: headersOf(session) });

/** Delete the session without the request that would also clear its cookies. */
async function endSession(session: SignedInSession): Promise<void> {
  await (await getAuth().$context).internalAdapter.deleteSession(session.token);
}

function setBan(userId: string, banExpires: number | null = null): Promise<unknown> {
  return env.DB.prepare("UPDATE user SET banned = 1, banExpires = ? WHERE id = ?")
    .bind(banExpires, userId)
    .run();
}

function insertSeek(userId: string): Promise<unknown> {
  return env.DB.prepare(
    "INSERT INTO seeks (userId, pool, generation, maxActiveMatches, createdAt) VALUES (?, 'async', 'g', 3, ?)",
  )
    .bind(userId, seconds())
    .run();
}

async function seekers(): Promise<unknown[]> {
  const { results } = await env.DB.prepare("SELECT userId FROM seeks").all<{ userId: string }>();
  return results.map((row) => row.userId);
}

const phaseOf = (matchId: string) =>
  env.DB.prepare("SELECT phase FROM matches WHERE id = ?").bind(matchId).first<string>("phase");

/** A match's row, the first of its two seats its creator's. */
async function insertMatch(
  phase: MatchPhase,
  seats: [string, string],
  changes: Partial<MatchSetup> = {},
): Promise<MatchSetup> {
  const board = fogSetup(false);
  const setup: MatchSetup = {
    ...board,
    ...changes,
    matchId: `m${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`,
    creatorUserId: seats[0],
    players: board.players.map((player, slot) => ({ ...player, userId: seats[slot]! })),
  };
  await insertMatchRow(setup, phase);
  return setup;
}

const matchObject = (matchId: string) =>
  env.MATCHES.get(env.MATCHES.idFromName(matchDurableObjectName(matchId)));

/** An active match whose durable object holds its board. */
async function activeMatch(seats: [string, string]): Promise<string> {
  const setup = await insertMatch("active", seats);
  await runInDurableObject(matchObject(setup.matchId), (instance) => {
    instance["appendEvent"]({ kind: "setup", payload: setup });
  });
  onTestFinished(() => runInDurableObject(matchObject(setup.matchId), closeHost));
  return setup.matchId;
}

/** The page's end of an accepted socket, and the close code it hears. */
function pageEnd(response: Response): { ws: WebSocket; closed: Promise<number> } {
  expect(response.status).toBe(101);
  const ws = response.webSocket!;
  ws.accept();
  const closed = new Promise<number>((resolve) => {
    ws.addEventListener("close", (event) => resolve(event.code));
  });
  return { ws, closed };
}

/** The socket still answers: a close sent before the answer would arrive first. */
async function expectOpen({ ws, closed }: ReturnType<typeof pageEnd>): Promise<void> {
  const answered = new Promise<string>((resolve) => {
    ws.addEventListener("message", ({ data }) => {
      if (data === "pong" || String(data).includes("invalid message")) resolve("answered");
    });
  });
  // The player's object answers a ping, and a match an order it cannot read.
  ws.send("ping");
  expect(await Promise.race([answered, closed])).toBe("answered");
}

const upgradeOf = (path: string, session: SignedInSession) =>
  new Request(`https://awbrn.test${path}`, {
    headers: { Upgrade: "websocket", cookie: session.cookie },
  });

const playerUpgrade = (session: SignedInSession) =>
  getPlayerStub(session.userId).fetch(upgradeOf("/api/player/ws", session));

const matchUpgrade = (matchId: string, session: SignedInSession) =>
  getMatchStub(matchId).fetch(upgradeOf(`/api/matches/${matchId}/ws`, session));

startDurableObjectBeforeTests(env.MATCHES);

afterEach(() => {
  vi.restoreAllMocks();
});

describe("a session the cookie still vouches for", () => {
  it("is refused once it has ended", async () => {
    const viewer = await signedIn();
    expect((await resolveSignedIn(requestOf(viewer)))?.session.session.id).toBe(viewer.sessionId);

    await endSession(viewer);

    expect(await getRequestSession(requestOf(viewer))).not.toBeNull();
    expect(await resolveSignedIn(requestOf(viewer))).toBeNull();
  });

  it("is refused while a ban holds, and allowed once the ban runs out", async () => {
    const viewer = await signedIn();

    await setBan(viewer.userId);
    expect(await getRequestSession(requestOf(viewer))).not.toBeNull();
    expect(await resolveSignedIn(requestOf(viewer))).toBeNull();

    await setBan(viewer.userId, seconds() - 60);
    expect((await resolveSignedIn(requestOf(viewer)))?.actor.userId).toBe(viewer.userId);
  });

  it("cannot open a socket while a ban holds", async () => {
    const [player, opponent] = await Promise.all([signedIn(), signedIn()]);
    const id = await activeMatch([player.userId, opponent.userId]);
    await setBan(player.userId);
    await expectSignedOut(await playerUpgrade(player));
    await expectSignedOut(await matchUpgrade(id, player));
  });

  it("acts with the role the database holds", async () => {
    const former = await signedIn("moderator");
    await env.DB.prepare("UPDATE user SET role = 'user' WHERE id = ?").bind(former.userId).run();
    expect(await getRequestSession(requestOf(former))).toMatchObject({
      user: { role: "moderator" },
    });
    expect((await resolveSignedIn(requestOf(former)))?.actor.role).toBe("user");
  });

  it("cannot rename its user through better-auth once it has ended", async () => {
    const [ended, active] = await Promise.all([signedIn(), signedIn()]);
    await endSession(ended);
    const rename = (session: SignedInSession) =>
      authApi().updateUser({ body: { name: "Renamed" }, headers: headersOf(session) });

    await expect(rename(ended)).rejects.toThrow();
    await expect(rename(active)).resolves.toBeDefined();
  });
});

describe("ending a session", () => {
  it("closes the sockets opened under it, and leaves the user's other sessions' open", async () => {
    const [player, opponent] = await Promise.all([signedIn(), signedIn()]);
    const elsewhere = await signInAgain(player.userId);
    const id = await activeMatch([player.userId, opponent.userId]);
    const here = [pageEnd(await playerUpgrade(player)), pageEnd(await matchUpgrade(id, player))];
    const others = [
      pageEnd(await playerUpgrade(elsewhere)),
      pageEnd(await matchUpgrade(id, elsewhere)),
      pageEnd(await matchUpgrade(id, opponent)),
    ];

    await authApi().signOut({ headers: headersOf(player) });

    for (const socket of here) expect(await socket.closed).toBe(SOCKET_SESSION_ENDED);
    for (const socket of others) await expectOpen(socket);
  });

  it("reaches a match that is still starting, and none that has not begun or is over", async () => {
    const [player, rival] = await Promise.all([signedIn(), signedIn()]);
    const ids: string[] = [];
    for (const phase of ["lobby", "starting", "active", "completed"] as const) {
      const { matchId } = await insertMatch(phase, [player.userId, rival.userId]);
      ids.push(env.MATCHES.idFromName(matchDurableObjectName(matchId)).toString());
    }
    const reached: string[] = [];
    vi.spyOn(env.MATCHES, "get").mockImplementation((id) => {
      reached.push(id.toString());
      return { closeSessionSockets: () => Promise.resolve() } as never;
    });

    await authApi().signOut({ headers: headersOf(player) });

    expect(reached.sort()).toEqual(ids.slice(1, 3).sort());
  });

  it("refuses a match upgrade that was still under way", async () => {
    const setup = fogSetup(false);
    await runInDurableObject(matchObject("upgrade"), async (instance) => {
      instance["appendEvent"]({ kind: "setup", payload: setup });
      instance.closeSessionSockets(["ended"]);
      const open = (sessionId: string) =>
        instance["handleWebSocketUpgrade"](new Request("https://awbrn.test/ws"), "user_os", setup, {
          sessionId,
        });
      await expectSignedOut(await open("ended"));
      expect((await open("other")).status).toBe(101);
      await closeHost(instance);
    });
  });

  it("refuses a player upgrade that was still under way", async () => {
    const player = await signedIn();
    const elsewhere = await signInAgain(player.userId);
    const object = env.PLAYERS.getByName(playerDurableObjectName(player.userId));
    // The session's row is still there, so only the object knows it has ended.
    await runInDurableObject(object, (instance) =>
      instance.closeSessionSockets([player.sessionId]),
    );
    await expectSignedOut(await playerUpgrade(player));
    pageEnd(await playerUpgrade(elsewhere)).ws.close();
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
    const { matchId: ownLobby } = await insertMatch("lobby", [banned.userId, rival.userId]);
    const { matchId: rivalsLobby } = await insertMatch("lobby", [rival.userId, banned.userId]);
    await env.DB.prepare("INSERT INTO seasons (number, startsAt, endsAt) VALUES (1, 0, ?)")
      .bind(seconds() + 86_400)
      .run();
    const pair = [banned.userId, rival.userId].sort() as [string, string];
    const { matchId: pending } = await insertMatch("pending", pair, { pool: "async", season: 1 });
    await env.DB.prepare(`
      INSERT INTO pairings
        (id, matchId, pool, season, userOneId, userTwoId, userOneSeekGeneration, userTwoSeekGeneration,
         status, createdAt, deadlineAt)
      VALUES ('pairing', ?, 'async', 1, ?, ?, 'g', 'g', 'pending', ?, ?)
    `)
      .bind(pending, ...pair, seconds(), seconds() + 86_400)
      .run();
    await insertSeek(banned.userId);
    await insertSeek(rival.userId);
    const active = await activeMatch([banned.userId, rival.userId]);
    const sockets = [
      pageEnd(await playerUpgrade(banned)),
      pageEnd(await playerUpgrade(elsewhere)),
      pageEnd(await matchUpgrade(active, banned)),
      pageEnd(await matchUpgrade(active, elsewhere)),
    ];
    const rivals = pageEnd(await matchUpgrade(active, rival));
    const kick = vi.spyOn(MatchmakerDurableObject.prototype, "kick").mockResolvedValue(0);

    await authApi().banUser({ body: { userId: banned.userId }, headers: headersOf(moderator) });

    for (const socket of sockets) expect(await socket.closed).toBe(SOCKET_SESSION_ENDED);
    await expectOpen(rivals);

    expect(await seekers()).toEqual([rival.userId]);
    expect(await phaseOf(pending)).toBe("cancelled");
    expect(
      await env.DB.prepare(
        "SELECT p.status FROM pairings p JOIN match_voids v ON v.matchId = p.matchId",
      ).first("status"),
    ).toBe("refused");
    expect(kick.mock.calls).toEqual([["async"]]);

    expect(await phaseOf(ownLobby)).toBe("cancelled");
    const page = await readMatchPage(ownLobby, rival.userId, null, null);
    expect(page.name).toBe(CLOSED_LOBBY_NAME);
    expect(await phaseOf(rivalsLobby)).toBe("lobby");
    const seats = await env.DB.prepare("SELECT userId FROM match_participants WHERE matchId = ?")
      .bind(rivalsLobby)
      .all();
    expect(seats.results).toEqual([{ userId: rival.userId }]);
    // A match under way is left to the clock.
    expect(await phaseOf(active)).toBe("active");
  });

  it("still ends every session, and closes what it can reach, when a step fails", async () => {
    const [moderator, banned, rival] = await Promise.all([
      signedIn("admin"),
      signedIn(),
      signedIn(),
    ]);
    const elsewhere = await signInAgain(banned.userId);
    const id = await activeMatch([banned.userId, rival.userId]);
    const sockets = [
      pageEnd(await matchUpgrade(id, banned)),
      pageEnd(await matchUpgrade(id, elsewhere)),
    ];
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.spyOn(env.PLAYERS, "getByName").mockReturnValue({
      closeSessionSockets: () => Promise.reject(new Error("the object is away")),
    } as never);
    // The seeks and lobbies are written in batches.
    vi.spyOn(env.DB, "batch").mockRejectedValue(new Error("the database is away"));

    await authApi().banUser({ body: { userId: banned.userId }, headers: headersOf(moderator) });

    expect(logged).toHaveBeenCalled();
    const sessions = await env.DB.prepare("SELECT COUNT(*) AS n FROM session WHERE userId = ?")
      .bind(banned.userId)
      .first("n");
    expect(sessions).toBe(0);
    for (const socket of sockets) expect(await socket.closed).toBe(SOCKET_SESSION_ENDED);
  });

  // The plugin reports at most a hundred of the sessions it revokes.
  it("closes the user's sockets before the plugin revokes any session", async () => {
    const banned = await signedIn();
    const open = pageEnd(await playerUpgrade(banned));
    await withdrawBannedUser({ id: banned.userId, banned: true });
    expect(await open.closed).toBe(SOCKET_SESSION_ENDED);
  });

  it("is not carried out on a user who is only renamed", async () => {
    const [player, rival] = await Promise.all([signedIn(), signedIn()]);
    const { matchId } = await insertMatch("lobby", [player.userId, rival.userId]);
    await insertSeek(player.userId);

    await authApi().updateUser({ body: { name: "Renamed" }, headers: headersOf(player) });

    expect(await seekers()).toContain(player.userId);
    expect(await phaseOf(matchId)).toBe("lobby");
  });
});
