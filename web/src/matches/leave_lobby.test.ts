import { env } from "cloudflare:workers";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import { beforeAll, describe, expect, it } from "vitest";
import { mapRevisions, maps, matches, matchParticipants, user } from "#/db/global.ts";
import { listMatches, listMyMatches, mutateMatch, readMatchPage } from "./matches.server.ts";
import { defaultMatchClock, type MatchPhase } from "./schemas.ts";

const db = drizzle(env.DB);

const MAP_ID = "leavelobby01";
const INVITE = "leave-lobby-invite";
const host = { id: "leave-host", name: "Leave Host" };
const guest = { id: "leave-guest", name: "Leave Guest" };

beforeAll(async () => {
  const now = new Date();
  for (const { id, name } of [host, guest]) {
    await db.insert(user).values({
      id,
      name,
      nameKey: id,
      email: `${id}@example.com`,
      emailVerified: true,
      updatedAt: now,
    });
  }
  await db.insert(maps).values({
    id: MAP_ID,
    name: "Leave Valley",
    author: "Map maker",
    currentRevision: 1,
    createdAt: now,
    updatedAt: now,
  });
  await db.insert(mapRevisions).values({
    mapId: MAP_ID,
    revision: 1,
    contentHash: "hash-leave",
    width: 10,
    height: 10,
    playerCount: 3,
    propertySignature: "",
    unitSignature: "",
    createdAt: now,
  });
});

/** A three seat lobby whose seats are held in order; null is the CPU. */
async function seedLobby(
  id: string,
  holders: readonly (string | null)[],
  { isPrivate = false, phase = "lobby" }: { isPrivate?: boolean; phase?: MatchPhase } = {},
): Promise<string> {
  const now = new Date();
  await db.insert(matches).values({
    id,
    name: "Leave Lobby Test",
    phase,
    creatorUserId: host.id,
    mapId: MAP_ID,
    mapRevision: 1,
    maxPlayers: 3,
    isPrivate,
    joinSlug: isPrivate ? INVITE : null,
    settings: {
      fogEnabled: false,
      startingFunds: 1000,
      hotseatEnabled: true,
      bannedCoIds: [],
      clock: defaultMatchClock,
    },
    createdAt: now,
    updatedAt: now,
  });
  for (const [slotIndex, userId] of holders.entries()) {
    await db.insert(matchParticipants).values({
      matchId: id,
      userId,
      aiProfileId: userId === null ? "ai-medium-v2" : null,
      slotIndex,
      factionId: slotIndex + 1,
      ready: userId === null,
      joinedAt: now,
      updatedAt: now,
    });
  }
  return id;
}

async function phaseOf(matchId: string) {
  const row = await db
    .select({ phase: matches.phase })
    .from(matches)
    .where(eq(matches.id, matchId))
    .get();
  return row?.phase;
}

async function listedIds(): Promise<string[]> {
  const result = await listMatches({});
  if (!result.ok) throw new Error(result.error.message);
  return result.value.matches.map((match) => match.matchId);
}

describe("leaving a lobby", () => {
  it("closes the lobby when the last person leaves, CPU seats or not", async () => {
    const matchId = await seedLobby("leavelast001", [host.id, null]);
    expect(await listedIds()).toContain(matchId);

    const left = await mutateMatch(matchId, host, { action: "leave", slotIndex: 0 });

    expect(left.ok ? left.value.match.phase : left.error).toBe("cancelled");
    expect(await listedIds()).not.toContain(matchId);
  });

  it("keeps the lobby open while anybody is seated", async () => {
    const matchId = await seedLobby("leavesome001", [host.id, guest.id]);

    const left = await mutateMatch(matchId, host, { action: "leave", slotIndex: 0 });

    expect(left.ok ? left.value.match.phase : left.error).toBe("lobby");
    expect(await listedIds()).toContain(matchId);
  });

  it("keeps the lobby open while a hotseat player holds another seat", async () => {
    const matchId = await seedLobby("leavehot0001", [host.id, host.id]);

    await mutateMatch(matchId, host, { action: "leave", slotIndex: 0 });
    expect(await phaseOf(matchId)).toBe("lobby");

    await mutateMatch(matchId, host, { action: "leave", slotIndex: 1 });
    expect(await phaseOf(matchId)).toBe("cancelled");
  });

  it("does not close a lobby for someone who has no seat in it", async () => {
    // A new lobby is empty until its host takes their seat.
    const matchId = await seedLobby("leavenone001", []);

    const left = await mutateMatch(matchId, guest, { action: "leave", slotIndex: 0 });

    expect(left.ok ? null : left.error.code).toBe("notParticipant");
    expect(await phaseOf(matchId)).toBe("lobby");
  });

  it("answers a guest who leaves a private lobby by their invite", async () => {
    const matchId = await seedLobby("leavepriv001", [host.id, guest.id], { isPrivate: true });

    const left = await mutateMatch(matchId, guest, {
      action: "leave",
      slotIndex: 1,
      joinSlug: INVITE,
    });

    expect(left.ok ? left.value.match.participants.map((seat) => seat.userId) : left.error).toEqual(
      [host.id],
    );
  });
});

describe("a host closing their lobby", () => {
  it("is refused to anybody else", async () => {
    const matchId = await seedLobby("hostclose001", [host.id, guest.id]);

    const refused = await mutateMatch(matchId, guest, { action: "close" });

    expect(refused.ok ? null : refused.error.code).toBe("notHost");
    expect(await phaseOf(matchId)).toBe("lobby");
  });

  it("closes it whoever is seated, and they are told", async () => {
    const matchId = await seedLobby("hostclose002", [host.id, guest.id]);

    const closed = await mutateMatch(matchId, host, { action: "close" });

    expect(closed.ok ? closed.value.match.phase : closed.error).toBe("cancelled");
    expect(await listedIds()).not.toContain(matchId);
    expect((await readMatchPage(matchId, guest.id, null, null)).phase).toBe("cancelled");
    const joined = await mutateMatch(matchId, guest, {
      action: "join",
      slotIndex: 2,
      factionId: 3,
    });
    expect(joined.ok ? null : joined.error.code).toBe("matchNotLobby");
  });

  it("is refused once the match has started", async () => {
    const matchId = await seedLobby("hostclose003", [host.id, guest.id], { phase: "active" });

    const refused = await mutateMatch(matchId, host, { action: "close" });

    expect(refused.ok ? null : refused.error.code).toBe("matchNotLobby");
    expect(await phaseOf(matchId)).toBe("active");
  });
});

it("still greets a player whose only lobby was closed as new", async () => {
  const newcomer = { id: "leave-newcomer", name: "Newcomer" };
  await db.insert(user).values({
    ...newcomer,
    nameKey: newcomer.id,
    email: "leave-newcomer@example.com",
    emailVerified: true,
    updatedAt: new Date(),
  });
  const matchId = await seedLobby("hostclose004", [host.id, newcomer.id]);
  await mutateMatch(matchId, host, { action: "close" });

  const mine = await listMyMatches(newcomer.id);
  expect(mine.ok && mine.value).toEqual({ matches: [], hasPlayed: false });
});
