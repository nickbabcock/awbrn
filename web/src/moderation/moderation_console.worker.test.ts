import { env } from "cloudflare:workers";
import { drizzle } from "drizzle-orm/d1";
import { beforeAll, describe, expect, it } from "vitest";
import { actorFromRole } from "#/auth/actor.ts";
import { displayNameKey } from "#/auth/display_name.ts";
import { mapRevisions, maps, matches, user } from "#/db/global.ts";
import { defaultMatchClock, type MatchPhase } from "#/matches/schemas.ts";
import { mayOpenModerationConsole } from "./console_access.ts";
import { findPlayersForModeration, readPlayerForModeration } from "./moderation.server.ts";

const db = drizzle(env.DB);

const player = actorFromRole("console-player", "user");
const moderator = actorFromRole("console-moderator", "moderator");
const admin = actorFromRole("console-admin", "admin");
const NOW = new Date("2026-06-01T00:00:00Z");

const TARGET = "console-target";

beforeAll(async () => {
  const people = [
    { id: player.userId, name: "Plain Player", role: "user" },
    { id: moderator.userId, name: "Staff Moderator", role: "moderator" },
    { id: admin.userId, name: "Staff Admin", role: "admin" },
    { id: TARGET, name: "Griefer 100%", role: null },
    { id: "console-other", name: "griefer", role: null },
    { id: "console-accented", name: "Éric Ölund", role: null },
    { id: "console-stern", name: "Stern", role: null },
    { id: "console-long", name: "さくらんぼのたねをまくひとたちのうたごえ", role: null },
    {
      id: "console-banned",
      name: "Banned Griefer",
      role: null,
      banned: true,
      banReason: "spam",
      banExpires: new Date("2026-07-01T00:00:00Z"),
    },
    {
      id: "console-expired",
      name: "Expired Griefer",
      role: null,
      banned: true,
      banReason: "spam",
      banExpires: new Date("2026-05-01T00:00:00Z"),
    },
  ];
  for (const person of people) {
    await db.insert(user).values({
      email: `${person.id}@example.com`,
      emailVerified: true,
      updatedAt: NOW,
      nameKey: displayNameKey(person.name),
      ...person,
    });
  }

  for (const [id, hiddenAt] of [
    ["consolemap01", null],
    ["consolemap02", NOW],
  ] as const) {
    await db.insert(maps).values({
      id,
      name: `Map ${id}`,
      author: "Griefer 100%",
      authorUserId: TARGET,
      currentRevision: 1,
      hiddenAt,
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

  for (const [id, phase] of [
    ["consolelobby1", "lobby"],
    ["consoleactive", "active"],
    ["consoleclosed", "cancelled"],
  ] as [string, MatchPhase][]) {
    await db.insert(matches).values({
      id,
      name: `Lobby ${id}`,
      phase,
      creatorUserId: TARGET,
      mapId: "consolemap01",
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
    });
  }
});

async function refusal(promise: Promise<unknown>): Promise<number | null> {
  try {
    await promise;
    return null;
  } catch (error) {
    return error instanceof Response ? error.status : -1;
  }
}

describe("who opens the moderation console", () => {
  it("is moderators and admins, and nobody else", () => {
    expect(mayOpenModerationConsole(null)).toBe(false);
    expect(mayOpenModerationConsole(player)).toBe(false);
    expect(mayOpenModerationConsole(moderator)).toBe(true);
    expect(mayOpenModerationConsole(admin)).toBe(true);
  });
});

describe("looking a player up", () => {
  it("is refused to a player", async () => {
    expect(await refusal(findPlayersForModeration(player, "griefer", NOW))).toBe(403);
    expect(await refusal(readPlayerForModeration(player, TARGET, NOW))).toBe(403);
  });

  it("finds by id first, then the exact name, then names that hold the text", async () => {
    const byName = await findPlayersForModeration(moderator, "GRIEFER", NOW);
    expect(byName.map((found) => found.id)).toEqual([
      "console-other",
      "console-banned",
      "console-expired",
      TARGET,
    ]);

    const byId = await findPlayersForModeration(admin, TARGET, NOW);
    expect(byId.map((found) => found.id)).toEqual([TARGET]);
  });

  it.each([
    ["its exact text", "Éric Ölund", "console-accented"],
    ["another case", "éric öl", "console-accented"],
    ["no accents", "eric_olund", "console-accented"],
    ["a part that stops inside rn", "Ster", "console-stern"],
    ["a name as long as one may be", "さくらんぼのたねをまくひとたちのうたごえ", "console-long"],
  ])("finds a name by %s", async (_what, query, id) => {
    const found = await findPlayersForModeration(moderator, query, NOW);
    expect(found.map((row) => row.id)).toEqual([id]);
  });

  it("reads a percent sign as itself, not as a wildcard", async () => {
    const found = await findPlayersForModeration(moderator, "%", NOW);
    expect(found.map((row) => row.id)).toEqual([TARGET]);
  });

  it("says whether a ban is in force, and never carries an email", async () => {
    const found = await findPlayersForModeration(moderator, "griefer", NOW);
    const byId = new Map(found.map((row) => [row.id, row]));

    expect(byId.get("console-banned")).toMatchObject({ banned: true, banReason: "spam" });
    expect(byId.get("console-expired")).toMatchObject({ banned: false, banReason: "spam" });
    expect(byId.get(TARGET)).toMatchObject({ banned: false, role: "user" });
    for (const row of found) expect(JSON.stringify(row)).not.toContain("@example.com");
  });
});

describe("reading a player for moderation", () => {
  it("lists every map they wrote, hidden ones too, and only their open lobbies", async () => {
    const detail = await readPlayerForModeration(moderator, TARGET, NOW);

    expect(detail?.player).toMatchObject({ id: TARGET, name: "Griefer 100%" });
    expect(detail?.maps.map((map) => [map.mapId, map.hiddenAt !== null]).sort()).toEqual([
      ["consolemap01", false],
      ["consolemap02", true],
    ]);
    expect(detail?.lobbies.map((lobby) => lobby.matchId)).toEqual(["consolelobby1"]);
  });

  it("answers a missing player with null", async () => {
    expect(await readPlayerForModeration(moderator, "console-nobody", NOW)).toBeNull();
  });
});
