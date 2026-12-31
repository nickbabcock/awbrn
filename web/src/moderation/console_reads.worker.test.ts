/**
 * The console's reads against a real database: a player's record, the people
 * in a match, and the log's names, reversals and pages.
 */

import { env } from "cloudflare:workers";
import { drizzle } from "drizzle-orm/d1";
import { beforeAll, describe, expect, it } from "vitest";
import { actorFromRole } from "#/auth/actor.ts";
import {
  mapRevisions,
  maps,
  matchParticipants,
  matches,
  moderationActions,
  user,
} from "#/db/global.ts";
import { defaultMatchClock, type MatchPhase } from "#/matches/schemas.ts";
import { readMatchPlayers, readPlayerRecord } from "./console_reads.server.ts";
import { listModerationActions } from "./moderation.server.ts";
import type { ModerationAction, ModerationSubject } from "./schemas.ts";

const db = drizzle(env.DB);

const player = actorFromRole("reads-player", "user");
const moderator = actorFromRole("reads-moderator", "moderator");
const otherModerator = actorFromRole("reads-moderator-2", "moderator");
const NOW = new Date("2026-06-01T00:00:00Z");

const TARGET = "reads-target";
const BYSTANDER = "reads-bystander";

/** A moment `minutes` after NOW, so rows have a known order. */
const at = (minutes: number) => new Date(NOW.getTime() + minutes * 60_000);

let nextId = 0;
async function logAct(
  actorUserId: string,
  action: ModerationAction,
  subjectType: ModerationSubject,
  subjectId: string,
  createdAt: Date,
  id = `rd${String(nextId++).padStart(14, "0")}`,
): Promise<string> {
  await db.insert(moderationActions).values({
    id,
    actorUserId,
    action,
    subjectType,
    subjectId,
    reason: `${action} on ${subjectId}`,
    createdAt,
  });
  return id;
}

async function addMap(id: string, authorUserId: string): Promise<void> {
  await db.insert(maps).values({
    id,
    name: `Map ${id}`,
    author: authorUserId,
    authorUserId,
    currentRevision: 1,
    createdAt: NOW,
    updatedAt: NOW,
  });
  await db.insert(mapRevisions).values({
    mapId: id,
    revision: 1,
    contentHash: `hash-${id}`,
    width: 10,
    height: 10,
    playerCount: 2,
    propertySignature: "",
    unitSignature: "",
    createdAt: NOW,
  });
}

async function addMatch(id: string, creatorUserId: string, phase: MatchPhase): Promise<void> {
  await db.insert(matches).values({
    id,
    name: `Match ${id}`,
    phase,
    creatorUserId,
    mapId: "readsmap0001",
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
    createdAt: NOW,
    updatedAt: NOW,
    startedAt: phase === "lobby" ? null : NOW,
  });
}

async function seat(matchId: string, slotIndex: number, userId: string | null): Promise<void> {
  await db.insert(matchParticipants).values({
    matchId,
    slotIndex,
    userId,
    aiProfileId: userId === null ? "ai-easy-v2" : null,
    factionId: slotIndex + 1,
    ready: true,
    joinedAt: NOW,
    updatedAt: NOW,
  });
}

beforeAll(async () => {
  const people = [
    { id: player.userId, name: "Reads Player", role: "user" },
    { id: moderator.userId, name: "Reads Moderator", role: "moderator" },
    { id: otherModerator.userId, name: "Second Moderator", role: "moderator" },
    { id: TARGET, name: "Reads Target", role: null },
    { id: BYSTANDER, name: "Reads Bystander", role: null },
  ];
  for (const person of people) {
    await db.insert(user).values({
      email: `${person.id}@example.com`,
      emailVerified: true,
      createdAt: NOW,
      updatedAt: NOW,
      nameKey: person.id,
      ...person,
    });
  }

  await addMap("readsmap0001", TARGET);
  await addMap("readsmap0002", BYSTANDER);
  await addMatch("readslobby01", TARGET, "lobby");
  await addMatch("readslobby02", BYSTANDER, "lobby");
  await addMatch("readsmatch01", BYSTANDER, "active");
  await seat("readsmatch01", 0, BYSTANDER);
  await seat("readsmatch01", 1, null);
  await seat("readsmatch01", 2, TARGET);
});

async function refusal(promise: Promise<unknown>): Promise<number | null> {
  try {
    await promise;
    return null;
  } catch (error) {
    return error instanceof Response ? error.status : -1;
  }
}

describe("a player's record", () => {
  beforeAll(async () => {
    await logAct(moderator.userId, "user.ban", "user", TARGET, at(1));
    await logAct(moderator.userId, "map.hide", "map", "readsmap0001", at(2));
    await logAct(moderator.userId, "map.rank", "map_revision", "readsmap0001:1", at(3));
    await logAct(moderator.userId, "match.close", "match", "readslobby01", at(4));
    // Acts on someone else, and on their map and lobby.
    await logAct(moderator.userId, "user.ban", "user", BYSTANDER, at(5));
    await logAct(moderator.userId, "map.hide", "map", "readsmap0002", at(6));
    await logAct(moderator.userId, "match.close", "match", "readslobby02", at(7));
    await logAct(moderator.userId, "map.rank", "map_revision", "readsmap0002:1", at(9));
    // A subject of another kind that happens to share the player's id is not them.
    await logAct(moderator.userId, "map.hide", "map", TARGET, at(8));
  });

  it("is refused to a player", async () => {
    expect(await refusal(readPlayerRecord(player, TARGET))).toBe(403);
  });

  it("holds the acts on them, their maps and their lobbies, newest first, and no one else's", async () => {
    const record = await readPlayerRecord(moderator, TARGET);
    expect(record.map((row) => [row.action, row.subjectId])).toEqual([
      ["match.close", "readslobby01"],
      ["map.rank", "readsmap0001:1"],
      ["map.hide", "readsmap0001"],
      ["user.ban", TARGET],
    ]);
  });

  it("names each subject and never carries an email", async () => {
    const record = await readPlayerRecord(moderator, TARGET);
    expect(record.map((row) => row.subjectName)).toEqual([
      "Match readslobby01",
      "Map readsmap0001",
      "Map readsmap0001",
      "Reads Target",
    ]);
    expect(record[0]?.actorName).toBe("Reads Moderator");
    for (const row of record) {
      expect(Object.keys(row).sort()).toEqual([
        "action",
        "actorName",
        "actorUserId",
        "createdAt",
        "details",
        "id",
        "reason",
        "reverses",
        "subjectId",
        "subjectName",
        "subjectType",
      ]);
      expect(JSON.stringify(row)).not.toContain("@example.com");
    }
  });
});

describe("the people in a match", () => {
  it("is refused to a player", async () => {
    expect(await refusal(readMatchPlayers(player, "readsmatch01", NOW))).toBe(403);
  });

  it("lists each person by seat, leaves out the server's seats, and carries no email", async () => {
    const match = await readMatchPlayers(moderator, "readsmatch01", NOW);
    expect(match).toMatchObject({
      matchId: "readsmatch01",
      name: "Match readsmatch01",
      phase: "active",
      startedAt: NOW.toISOString(),
      completedAt: null,
    });
    expect(match?.players.map((person) => [person.id, person.name])).toEqual([
      [BYSTANDER, "Reads Bystander"],
      [TARGET, "Reads Target"],
    ]);
    expect(JSON.stringify(match)).not.toContain("@example.com");
  });

  it("answers a missing match with null", async () => {
    expect(await readMatchPlayers(moderator, "readsnomatch", NOW)).toBeNull();
  });
});

describe("the log", () => {
  const SUBJECT = "reads-reversed";
  let firstBan = "";
  let secondBan = "";
  let unban = "";
  let hide = "";

  beforeAll(async () => {
    await db.insert(user).values({
      id: SUBJECT,
      name: "Reversed Player",
      nameKey: SUBJECT,
      email: `${SUBJECT}@example.com`,
      emailVerified: true,
      createdAt: NOW,
      updatedAt: NOW,
    });
    firstBan = await logAct(moderator.userId, "user.ban", "user", SUBJECT, at(100));
    await logAct(moderator.userId, "user.unban", "user", SUBJECT, at(101));
    secondBan = await logAct(otherModerator.userId, "user.ban", "user", SUBJECT, at(102));
    // A ban on someone else, between the two, is never the one reversed.
    await logAct(moderator.userId, "user.ban", "user", BYSTANDER, at(103));
    unban = await logAct(moderator.userId, "user.unban", "user", SUBJECT, at(104));
    // An older hide, which the put back below must pass over for the latest.
    await logAct(moderator.userId, "map.hide", "map", "readsmap0002", at(98));
    hide = await logAct(moderator.userId, "map.hide", "map", "readsmap0002", at(105));
    await logAct(moderator.userId, "map.unhide", "map", "readsmap0002", at(106));
    await logAct(moderator.userId, "user.ban", "user", "reads-gone-user", at(107));
  });

  it("pairs a reversal with the latest earlier act of its kind on the same subject", async () => {
    const rows = await listModerationActions({ subjectType: "user", subjectId: SUBJECT });
    const byId = new Map(rows.map((row) => [row.id, row]));

    expect(byId.get(unban)?.reverses).toEqual({
      id: secondBan,
      actorName: "Second Moderator",
      createdAt: at(102).toISOString(),
    });
    const firstUnban = rows.find((row) => row.action === "user.unban" && row.id !== unban);
    expect(firstUnban?.reverses?.id).toBe(firstBan);
    for (const row of rows.filter((entry) => entry.action === "user.ban")) {
      expect(row.reverses).toBeNull();
    }
  });

  it("pairs a map put back with its hide", async () => {
    const rows = await listModerationActions({ subjectType: "map", subjectId: "readsmap0002" });
    const putBack = rows.find((row) => row.action === "map.unhide");
    expect(putBack?.reverses?.id).toBe(hide);
    // A hide with an earlier hide before it reverses nothing.
    const hides = rows.filter((row) => row.action === "map.hide");
    expect(hides.length).toBeGreaterThan(1);
    for (const row of hides) expect(row.reverses).toBeNull();
  });

  it("never pairs a reversal with an act logged after it in the same second", async () => {
    const subject = "reads-same-second";
    const earlier = await logAct(moderator.userId, "user.ban", "user", subject, at(300));
    const unbanned = await logAct(
      moderator.userId,
      "user.unban",
      "user",
      subject,
      at(301),
      "rdsame0000000005",
    );
    await logAct(moderator.userId, "user.ban", "user", subject, at(301), "rdsame0000000009");
    const rows = await listModerationActions({ subjectType: "user", subjectId: subject });
    expect(rows.find((row) => row.id === unbanned)?.reverses?.id).toBe(earlier);
  });

  it("pairs within one second by the order the acts were written, not by id", async () => {
    const subject = "reads-same-second-3";
    // The ban is written first, with the larger of the two random ids.
    const banned = await logAct(
      moderator.userId,
      "user.ban",
      "user",
      subject,
      at(320),
      "rdsame0000000099",
    );
    const unbanned = await logAct(
      moderator.userId,
      "user.unban",
      "user",
      subject,
      at(320),
      "rdsame0000000011",
    );
    const rows = await listModerationActions({ subjectType: "user", subjectId: subject });
    expect(rows.find((row) => row.id === unbanned)?.reverses?.id).toBe(banned);
  });

  it("pairs within one second when id order and write order agree", async () => {
    const subject = "reads-same-second-2";
    await logAct(moderator.userId, "user.ban", "user", subject, at(310));
    const sameSecond = await logAct(
      moderator.userId,
      "user.ban",
      "user",
      subject,
      at(311),
      "rdsame0000000013",
    );
    const unbanned = await logAct(
      moderator.userId,
      "user.unban",
      "user",
      subject,
      at(311),
      "rdsame0000000015",
    );
    const rows = await listModerationActions({ subjectType: "user", subjectId: subject });
    expect(rows.map((row) => row.id).slice(0, 2)).toEqual([unbanned, sameSecond]);
    expect(rows.find((row) => row.id === unbanned)?.reverses?.id).toBe(sameSecond);
  });

  it("falls back to no name when the subject is gone", async () => {
    const rows = await listModerationActions({ subjectId: "reads-gone-user" });
    expect(rows.map((row) => [row.subjectName, row.subjectId])).toEqual([
      [null, "reads-gone-user"],
    ]);
  });

  it("pages by the last row read, with no gap and no repeat", async () => {
    const all = await listModerationActions({ actorUserId: moderator.userId });
    const pages: string[][] = [];
    let before: { createdAt: string; id: string } | undefined;
    // A cursor that fails to move on would loop; no page count here comes near 20.
    for (let guard = 0; guard < 20; guard++) {
      const page = await listModerationActions({ actorUserId: moderator.userId, limit: 3, before });
      if (page.length === 0) break;
      pages.push(page.map((row) => row.id));
      const last = page.at(-1)!;
      before = { createdAt: last.createdAt, id: last.id };
    }
    expect(pages.flat()).toEqual(all.map((row) => row.id));
    expect(pages.every((page) => page.length <= 3)).toBe(true);
  });

  it("breaks a tie in time by id, so rows in the same second all appear once", async () => {
    const tied = [
      await logAct(
        otherModerator.userId,
        "map.hide",
        "map",
        "readsmap0001",
        at(200),
        "rdtie0000000000a",
      ),
      await logAct(
        otherModerator.userId,
        "map.hide",
        "map",
        "readsmap0001",
        at(200),
        "rdtie0000000000b",
      ),
      await logAct(
        otherModerator.userId,
        "map.hide",
        "map",
        "readsmap0001",
        at(200),
        "rdtie0000000000c",
      ),
    ];
    const first = await listModerationActions({ actorUserId: otherModerator.userId, limit: 2 });
    const last = first.at(-1)!;
    const rest = await listModerationActions({
      actorUserId: otherModerator.userId,
      limit: 2,
      before: { createdAt: last.createdAt, id: last.id },
    });
    expect([...first, ...rest].map((row) => row.id).slice(0, 3)).toEqual([...tied].reverse());
  });
});
