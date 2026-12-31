import { env } from "cloudflare:workers";
import { and, eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import { beforeAll, describe, expect, it } from "vitest";
import { actorFromRole } from "#/auth/actor.ts";
import { mapRevisions, mapSources, maps, moderationActions, user } from "#/db/global.ts";
import { pageSafeError } from "#/server_error_middleware.ts";
import { HIDDEN_MAP_AUTHOR, HIDDEN_MAP_NAME } from "./hidden_map.ts";
import {
  findCatalogEntry,
  findCurrentCatalogEntry,
  importAwbwMapToCatalog,
  listCatalogMaps,
  loadMapRevision,
  setMapHidden,
} from "./maps.server.ts";

const db = drizzle(env.DB);

const player = actorFromRole("hide-player", "user");
const moderator = actorFromRole("hide-moderator", "moderator");
const admin = actorFromRole("hide-admin", "admin");

beforeAll(async () => {
  const now = new Date();
  for (const actor of [player, moderator, admin]) {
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
});

/** A listed map the player wrote, named so one search finds every map a test adds. */
async function seedMap(id: string, name: string): Promise<string> {
  const now = new Date();
  await db.insert(maps).values({
    id,
    name,
    author: "Map maker",
    authorUserId: player.userId,
    currentRevision: 1,
    createdAt: now,
    updatedAt: now,
  });
  await env.CONTENT.put(
    `maps/doc/v1/hash-${id}`,
    JSON.stringify({ width: 1, height: 1, terrain: [1], units: [] }),
  );
  await db.insert(mapRevisions).values({
    mapId: id,
    revision: 1,
    contentHash: `hash-${id}`,
    width: 10,
    height: 10,
    playerCount: 2,
    propertySignature: "",
    unitSignature: "",
    createdAt: now,
  });
  return id;
}

async function refusal(promise: Promise<unknown>): Promise<number | null> {
  try {
    await promise;
    return null;
  } catch (error) {
    return error instanceof Response ? error.status : -1;
  }
}

async function catalogIds(search?: string): Promise<string[]> {
  return (await listCatalogMaps({ search })).maps.map((map) => map.mapId);
}

async function logFor(mapId: string) {
  return db
    .select({
      action: moderationActions.action,
      actorUserId: moderationActions.actorUserId,
      reason: moderationActions.reason,
    })
    .from(moderationActions)
    .where(and(eq(moderationActions.subjectType, "map"), eq(moderationActions.subjectId, mapId)))
    .all();
}

describe("hiding a map", () => {
  it("is refused to a player, even the map's author, and changes nothing", async () => {
    const mapId = await seedMap("hiderefuse01", "Refused Valley");
    expect(
      await refusal(setMapHidden({ mapId, hidden: true, actor: player, reason: "my own map" })),
    ).toBe(403);

    expect(await catalogIds("Refused Valley")).toEqual([mapId]);
    expect(await logFor(mapId)).toEqual([]);
  });

  it("takes the map off the board, out of search and off its page, and logs the reason", async () => {
    const shown = await seedMap("hideshown001", "Slur Valley A");
    const hidden = await seedMap("hidehidden01", "Slur Valley B");

    const result = await setMapHidden({
      mapId: hidden,
      hidden: true,
      actor: moderator,
      reason: "abusive name",
    });
    expect(result.hiddenAt).not.toBeNull();

    expect(await catalogIds()).toContain(shown);
    expect(await catalogIds()).not.toContain(hidden);
    expect(await catalogIds("Slur Valley")).toEqual([shown]);
    expect(await catalogIds("Slur Valley B")).toEqual([]);

    // Its own page is gone for visitors and players, and stays for staff.
    expect(await findCurrentCatalogEntry(hidden)).toBeNull();
    expect(await findCurrentCatalogEntry(hidden, player)).toBeNull();
    expect((await findCurrentCatalogEntry(hidden, moderator))?.hiddenAt).toBe(result.hiddenAt);
    expect((await findCurrentCatalogEntry(shown))?.hiddenAt).toBeNull();

    // A match names a revision, and that is still read, under a stand-in
    // name and author, since anybody can read a match's board.
    const entry = await findCatalogEntry({ mapId: hidden, revision: 1 });
    expect(entry).toMatchObject({
      mapId: hidden,
      hiddenAt: result.hiddenAt,
      name: HIDDEN_MAP_NAME,
      author: HIDDEN_MAP_AUTHOR,
    });
    expect((await loadMapRevision({ mapId: hidden, revision: 1 })).metadata).toMatchObject({
      name: HIDDEN_MAP_NAME,
      author: HIDDEN_MAP_AUTHOR,
    });
    expect((await findCatalogEntry({ mapId: shown, revision: 1 }))?.name).toBe("Slur Valley A");
    // Staff still read the real words on the map's own page.
    expect((await findCurrentCatalogEntry(hidden, moderator))?.name).toBe("Slur Valley B");

    expect(await logFor(hidden)).toEqual([
      { action: "map.hide", actorUserId: moderator.userId, reason: "abusive name" },
    ]);
  });

  it("answers a second hide with a conflict and writes no second record", async () => {
    const mapId = await seedMap("hidetwice001", "Twice Valley");
    await setMapHidden({ mapId, hidden: true, actor: moderator, reason: "abusive name" });

    expect(
      await refusal(setMapHidden({ mapId, hidden: true, actor: admin, reason: "again please" })),
    ).toBe(409);
    expect(await logFor(mapId)).toHaveLength(1);
  });

  it("gives one of two hides at once the change and the other a conflict", async () => {
    const mapId = await seedMap("hiderace0001", "Race Valley");

    const outcomes = await Promise.allSettled([
      setMapHidden({ mapId, hidden: true, actor: moderator, reason: "abusive name" }),
      setMapHidden({ mapId, hidden: true, actor: admin, reason: "abusive name" }),
    ]);

    expect(outcomes.filter((outcome) => outcome.status === "fulfilled")).toHaveLength(1);
    expect(await logFor(mapId)).toHaveLength(1);
  });

  it("refuses to import a hidden AWBW map again, in words the page shows", async () => {
    const mapId = await seedMap("hideawbw0001", "Imported Valley");
    await db.insert(mapSources).values({ mapId, source: "awbw", sourceMapId: 990001 });
    await setMapHidden({ mapId, hidden: true, actor: moderator, reason: "abusive name" });

    const request = new Request("https://awbrn.test/_serverFn/import");
    const refused = await importAwbwMapToCatalog(990001, request).catch((error: unknown) => error);
    const shown = pageSafeError(refused, request, "importAwbwMapFn");

    expect((shown as Error).message).toBe("a moderator took this map out of the catalog");
  });

  it("answers a missing map with a 404", async () => {
    expect(
      await refusal(
        setMapHidden({ mapId: "nosuchmap000", hidden: true, actor: moderator, reason: "gone" }),
      ),
    ).toBe(404);
  });

  it("puts the map back when a moderator unhides it, and not when a player asks", async () => {
    const mapId = await seedMap("hideback0001", "Return Valley");
    await setMapHidden({ mapId, hidden: true, actor: moderator, reason: "abusive name" });

    expect(
      await refusal(setMapHidden({ mapId, hidden: false, actor: player, reason: "let me back" })),
    ).toBe(403);
    expect(await catalogIds("Return Valley")).toEqual([]);

    const result = await setMapHidden({
      mapId,
      hidden: false,
      actor: admin,
      reason: "renamed by the author",
    });
    expect(result.hiddenAt).toBeNull();
    expect(await catalogIds("Return Valley")).toEqual([mapId]);
    expect((await findCurrentCatalogEntry(mapId))?.hiddenAt).toBeNull();
    expect((await logFor(mapId)).map((entry) => entry.action).sort()).toEqual([
      "map.hide",
      "map.unhide",
    ]);
  });
});
