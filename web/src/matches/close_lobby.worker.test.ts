import { env } from "cloudflare:workers";
import { and, eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import { isNotFound } from "@tanstack/react-router";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { actorFromRole } from "#/auth/actor.ts";
import { coRoster } from "#/co_roster.ts";
import {
  mapRevisions,
  maps,
  matches,
  matchParticipants,
  moderationActions,
  user,
} from "#/db/global.ts";
import { actRefusal, isAlreadyDone } from "#/moderation/moderation_failure.ts";
import { notFoundOn } from "#/not_found.ts";
import { pageSafeError } from "#/server_error_middleware.ts";
import { SERVER_FAILURE_MESSAGE } from "#/user_facing_error.ts";
import { MATCH_NOT_FOUND } from "./match_id.ts";
import { CLOSED_LOBBY_NAME } from "./match_visibility.ts";
import {
  closeLobby,
  closeLobbyRefusal,
  listMatches,
  mutateMatch,
  readMatchPage,
} from "./matches.server.ts";
import { defaultMatchClock, type MatchPhase } from "./schemas.ts";

const db = drizzle(env.DB);

const host = actorFromRole("close-host", "user");
const moderator = actorFromRole("close-moderator", "moderator");
const MAP_ID = "closelobby01";
const CO = coRoster[0]!.awbwId;

beforeAll(async () => {
  const now = new Date();
  for (const actor of [host, moderator]) {
    await db.insert(user).values({
      id: actor.userId,
      name: actor.userId,
      nameKey: actor.userId,
      email: `${actor.userId}@example.com`,
      emailVerified: true,
      role: actor.role,
      updatedAt: now,
    });
  }
  await db.insert(maps).values({
    id: MAP_ID,
    name: "Close Valley",
    author: "Map maker",
    currentRevision: 1,
    createdAt: now,
    updatedAt: now,
  });
  await db.insert(mapRevisions).values({
    mapId: MAP_ID,
    revision: 1,
    contentHash: "hash-close",
    width: 10,
    height: 10,
    playerCount: 2,
    propertySignature: "",
    unitSignature: "",
    createdAt: now,
  });
});

async function seedMatch(id: string, phase: MatchPhase = "lobby"): Promise<string> {
  const now = new Date();
  await db.insert(matches).values({
    id,
    name: "an abusive lobby name",
    phase,
    creatorUserId: host.userId,
    mapId: MAP_ID,
    mapRevision: 1,
    maxPlayers: 2,
    isPrivate: false,
    settings: {
      fogEnabled: false,
      startingFunds: 1000,
      hotseatEnabled: false,
      bannedCoIds: [],
      clock: defaultMatchClock,
    },
    createdAt: now,
    updatedAt: now,
  });
  return id;
}

async function phaseOf(matchId: string) {
  return db
    .select({ phase: matches.phase, completedAt: matches.completedAt })
    .from(matches)
    .where(eq(matches.id, matchId))
    .get();
}

async function logFor(matchId: string) {
  return db
    .select({
      action: moderationActions.action,
      actorUserId: moderationActions.actorUserId,
      reason: moderationActions.reason,
    })
    .from(moderationActions)
    .where(
      and(eq(moderationActions.subjectType, "match"), eq(moderationActions.subjectId, matchId)),
    )
    .all();
}

async function listedIds(): Promise<string[]> {
  const result = await listMatches({});
  if (!result.ok) throw new Error(result.error.message);
  return result.value.matches.map((match) => match.matchId);
}

describe("closing a lobby", () => {
  it("is refused to a player, even the host, and changes nothing", async () => {
    const matchId = await seedMatch("closerefuse1");

    const result = await closeLobby({ matchId, reason: "closing my own", actor: host });

    expect(result.ok ? null : result.error.httpStatus).toBe(403);
    expect((await phaseOf(matchId))?.phase).toBe("lobby");
    expect(await listedIds()).toContain(matchId);
    expect(await logFor(matchId)).toEqual([]);
  });

  it("cancels the lobby, takes it off the list, and logs the reason", async () => {
    const matchId = await seedMatch("closeopen001");

    const result = await closeLobby({ matchId, reason: "abusive name", actor: moderator });

    expect(result.ok).toBe(true);
    const row = await phaseOf(matchId);
    expect(row?.phase).toBe("cancelled");
    expect(row?.completedAt).not.toBeNull();
    expect(await listedIds()).not.toContain(matchId);
    expect(await logFor(matchId)).toEqual([
      { action: "match.close", actorUserId: moderator.userId, reason: "abusive name" },
    ]);
  });

  it("refuses a match that is past its lobby, and logs nothing", async () => {
    const matchId = await seedMatch("closeactive1", "active");

    const result = await closeLobby({ matchId, reason: "abusive name", actor: moderator });

    expect(result.ok ? null : result.error.code).toBe("matchNotLobby");
    expect((await phaseOf(matchId))?.phase).toBe("active");
    expect(await logFor(matchId)).toEqual([]);
  });

  it("answers a second close with a conflict and keeps one record", async () => {
    const matchId = await seedMatch("closetwice1");
    await closeLobby({ matchId, reason: "abusive name", actor: moderator });

    const again = await closeLobby({ matchId, reason: "abusive name", actor: moderator });

    expect(again.ok ? null : again.error.httpStatus).toBe(409);
    expect(await logFor(matchId)).toHaveLength(1);
  });

  it("answers a missing match with a 404", async () => {
    const result = await closeLobby({
      matchId: "nosuchmatch1",
      reason: "abusive name",
      actor: moderator,
    });
    expect(result.ok ? null : result.error.httpStatus).toBe(404);
  });
});

describe("what closeLobbyFn throws for a lobby it did not close", () => {
  const lobby = { act: "the lobby closed", subject: "lobby" } as const;

  /** The refusal as the console receives it, past the server's error filter. */
  async function refusalFor(close: ReturnType<typeof closeLobby>) {
    const result = await close;
    if (result.ok) throw new Error("expected the close to be refused");
    return pageSafeError(
      closeLobbyRefusal(result.error),
      new Request("https://awbrn.test/_serverFn/close"),
      "closeLobbyFn",
    );
  }

  it("answers a lobby no longer open with a 409 that a ban's sweep counts as closed", async () => {
    const matchId = await seedMatch("closerefus01");
    await closeLobby({ matchId, reason: "abusive name", actor: moderator });

    const shown = await refusalFor(
      closeLobby({ matchId, reason: "abusive name", actor: moderator }),
    );

    expect(shown).toBeInstanceOf(Response);
    expect((shown as Response).status).toBe(409);
    expect(isAlreadyDone(shown)).toBe(true);
    expect(actRefusal(shown, lobby)).toMatchObject({
      title: "That lobby is no longer open",
      outcome: "unchanged",
    });
  });

  it("answers a missing lobby with a 404, also already done", async () => {
    const shown = await refusalFor(
      closeLobby({ matchId: "nosuchmatch2", reason: "abusive name", actor: moderator }),
    );

    expect((shown as Response).status).toBe(404);
    expect(isAlreadyDone(shown)).toBe(true);
  });

  it("answers a player without the rank with a 403, which is not already done", async () => {
    const matchId = await seedMatch("closerefus02");

    const shown = await refusalFor(closeLobby({ matchId, reason: "closing my own", actor: host }));

    expect((shown as Response).status).toBe(403);
    expect(isAlreadyDone(shown)).toBe(false);
    expect(actRefusal(shown, lobby)).toMatchObject({
      title: "You can't do that any more",
      outcome: "unchanged",
    });
  });

  it("keeps a server failure off the page", () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const shown = pageSafeError(
        closeLobbyRefusal({
          code: "internal",
          message: "D1_ERROR: no such table",
          httpStatus: 500,
        }),
        new Request("https://awbrn.test/_serverFn/close"),
        "closeLobbyFn",
      );
      expect((shown as Error).message).toBe(SERVER_FAILURE_MESSAGE);
      expect(isAlreadyDone(shown)).toBe(false);
    } finally {
      vi.restoreAllMocks();
    }
  });
});

describe("what getMatchFn answers for a match's page", () => {
  it("answers a missing match with the router's 404, past the server's error filter", async () => {
    const thrown = await readMatchPage("nosuchmatch3", null, null, null).catch(
      (error: unknown) => error,
    );
    const shown = pageSafeError(
      thrown,
      new Request("https://awbrn.test/matches/nosuchmatch3"),
      "getMatchFn",
    );

    let routed: unknown = shown;
    try {
      notFoundOn(MATCH_NOT_FOUND)(shown);
    } catch (error) {
      routed = error;
    }
    expect(isNotFound(routed)).toBe(true);
  });

  it("keeps a closed lobby's name from everyone but staff", async () => {
    const matchId = await seedMatch("closepage001");
    await closeLobby({ matchId, reason: "abusive name", actor: moderator });

    const visitor = await readMatchPage(matchId, null, null, null);
    const hostView = await readMatchPage(matchId, host.userId, null, host);
    const staff = await readMatchPage(matchId, moderator.userId, null, moderator);

    expect(visitor.name).toBe(CLOSED_LOBBY_NAME);
    expect(hostView.name).toBe(CLOSED_LOBBY_NAME);
    expect(staff.name).toBe("an abusive lobby name");
  });

  it("keeps the name out of a seat change answered after the lobby closed", async () => {
    // The close lands between the seat change and the read that answers it:
    // here, as the full lobby tries to start.
    await env.DB.prepare(
      `CREATE TRIGGER close_racing AFTER UPDATE OF phase ON matches
       WHEN NEW.id IN ('closeseat001', 'closeseat002') AND NEW.phase = 'starting'
       BEGIN UPDATE matches SET phase = 'cancelled' WHERE id = NEW.id; END`,
    ).run();
    try {
      const answerFor = async (matchId: string, actor: typeof host) => {
        await seedMatch(matchId);
        const now = new Date();
        const seat = { matchId, joinedAt: now, updatedAt: now };
        await db.insert(matchParticipants).values([
          { ...seat, userId: actor.userId, slotIndex: 0, factionId: 1, coId: CO, ready: false },
          {
            ...seat,
            aiProfileId: "ai-medium-v2",
            slotIndex: 1,
            factionId: 2,
            coId: CO,
            ready: true,
          },
        ]);
        const ready = { action: "updateParticipant", slotIndex: 0, ready: true } as const;
        return mutateMatch(matchId, { id: actor.userId, name: actor.userId }, ready, () =>
          Promise.resolve(actor),
        );
      };

      const seated = await answerFor("closeseat001", host);
      const staff = await answerFor("closeseat002", moderator);

      expect(seated.ok ? seated.value.match.phase : seated.error).toBe("cancelled");
      expect(seated.ok && seated.value.match.name).toBe(CLOSED_LOBBY_NAME);
      expect(staff.ok && staff.value.match.name).toBe("an abusive lobby name");
    } finally {
      await env.DB.prepare("DROP TRIGGER close_racing").run();
    }
  });
});
