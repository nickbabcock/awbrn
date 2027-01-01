import { env } from "cloudflare:workers";
import { and, eq, inArray } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { actorFromRole, type Actor } from "#/auth/actor.ts";
import { awbwMapDataSchema } from "#/awbw/schemas.ts";
import { MAP_QUOTA } from "#/content_quotas.ts";
import { canonicalizeMapDocument } from "#/server_wasm.ts";
import map178597 from "../../../assets/maps/178597.json";
import { mapScreenshotKey } from "./map_screenshot.ts";
import { mapRevisions, maps, user } from "#/db/global.ts";
import { MAP_CATALOG_PAGE_SIZE } from "./map_catalog.ts";
import type { AwbrnMapDocument } from "./map_document.ts";
import { pageSafeError } from "#/server_error_middleware.ts";
import { SERVER_FAILURE_MESSAGE, UserFacingError } from "#/user_facing_error.ts";
import { saveFailure } from "./map_editor.ts";
import {
  boardRefusal,
  listCatalogMaps,
  loadMapRevision,
  mapQuotaNotice,
  saveEditedMap,
  storeAwbwMap,
} from "./maps.server.ts";
import {
  MAP_AUTHOR_MAX,
  MAP_NAME_MAX,
  MAP_SAVE_REFUSALS,
  mapSaveRequestSchema,
  parseMapSaveRequest,
  type MapRank,
} from "./schemas.ts";

const db = drizzle(env.DB);

/**
 * More maps than a page holds. The rank B run straddles the first page
 * boundary, and its maps are added three to a second so the last map of the
 * page shares its age with the first map of the next one.
 */
const RUNS: { rank: MapRank | null; place: number; count: number }[] = [
  { rank: "S", place: 0, count: 6 },
  { rank: "A", place: 1, count: 6 },
  { rank: "B", place: 2, count: 16 },
  { rank: null, place: 4, count: 6 },
];

const SEED = RUNS.flatMap((run) =>
  Array.from({ length: run.count }, (_, index) => ({ ...run, second: Math.floor(index / 3) })),
).map((map, index, all) => ({
  ...map,
  // Ids that do not follow the insertion order, so only the tie-break orders them.
  id: `map${String((index * 11) % all.length).padStart(9, "0")}`,
}));

beforeAll(async () => {
  const epoch = Date.UTC(2026, 0, 1);
  // One map to a statement, since D1 caps the variables a statement binds.
  for (const map of SEED) {
    await db.insert(maps).values({
      id: map.id,
      name: map.id,
      author: "Bamboozle",
      currentRevision: 1,
      createdAt: new Date(epoch + map.second * 1000),
      updatedAt: new Date(epoch),
    });
    await db.insert(mapRevisions).values({
      mapId: map.id,
      revision: 1,
      contentHash: `hash-${map.id}`,
      width: 20,
      height: 20,
      playerCount: 2,
      propertySignature: "",
      unitSignature: "",
      rank: map.rank,
      createdAt: new Date(epoch),
      lastSeenAt: new Date(epoch),
    });
  }
});

describe("map catalog listing", () => {
  it("pages through every map once, best rank first, then newest, then highest id", async () => {
    const expected = SEED.toSorted(
      (left, right) =>
        left.place - right.place ||
        right.second - left.second ||
        (right.id < left.id ? -1 : right.id > left.id ? 1 : 0),
    );
    const [lastOfPage, firstOfNext] = expected.slice(
      MAP_CATALOG_PAGE_SIZE - 1,
      MAP_CATALOG_PAGE_SIZE + 1,
    );
    expect(lastOfPage).toMatchObject({ rank: "B", second: firstOfNext?.second });

    const seen: string[] = [];
    let cursor: string | undefined;
    let pages = 0;
    do {
      const page = await listCatalogMaps({ cursor });
      seen.push(...page.maps.map((map) => map.mapId));
      cursor = page.nextCursor ?? undefined;
      pages += 1;
    } while (cursor && pages < 10);

    expect(pages).toBe(2);
    expect(seen).toEqual(expected.map((map) => map.id));
  });
});

function draft(terrainId = 1): AwbrnMapDocument {
  const terrain = Array.from({ length: 25 }, () => 1);
  terrain[0] = terrainId;
  return {
    map_format: 1,
    width: 5,
    height: 5,
    terrain,
    units: [],
    metadata: { name: "Draft", author: "Map maker", player_count: 0 },
  };
}

function serveAssets() {
  const assetsFetch = env.ASSETS.fetch.bind(env.ASSETS);
  vi.spyOn(env.ASSETS, "fetch").mockImplementation((input, init) => {
    const url = new URL(
      typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
    );
    const assetsPath = url.pathname.lastIndexOf("/assets/");
    if (assetsPath !== -1) {
      url.pathname = url.pathname.slice(assetsPath + "/assets".length);
    }
    return assetsFetch(url, init);
  });
}

describe("saving map drafts", () => {
  it("stores unfinished boards and rejects stale edits atomically", async () => {
    serveAssets();
    const userId = `map-save-${crypto.randomUUID()}`;
    const actor = actorFromRole(userId, "user");
    let mapId: string | undefined;
    try {
      await db.insert(user).values({
        id: userId,
        name: "Map maker",
        nameKey: userId,
        email: `${userId}@example.com`,
        emailVerified: true,
        updatedAt: new Date(),
      });

      const created = await saveEditedMap(
        mapSaveRequestSchema.parse({ name: "Draft", document: draft() }),
        actor,
      );
      mapId = created.mapId;

      expect(created).toMatchObject({ revision: 1, written: true });
      await expect(
        saveEditedMap(
          mapSaveRequestSchema.parse({
            mapId,
            expectedRevision: 1,
            expectedName: "Draft",
            name: "Taken",
            document: draft(2),
          }),
          actorFromRole(`map-save-other-${crypto.randomUUID()}`, "user"),
        ),
      ).rejects.toThrow(MAP_SAVE_REFUSALS.forbidden);
      await expect(loadMapRevision({ mapId, revision: 1 })).resolves.toMatchObject({
        metadata: { player_count: 0 },
      });

      const candidates = [draft(2), draft(3)];
      const results = await Promise.allSettled(
        candidates.map((document) =>
          saveEditedMap(
            mapSaveRequestSchema.parse({
              mapId,
              expectedRevision: 1,
              expectedName: "Draft",
              name: "Concurrent winner",
              document,
            }),
            actor,
          ),
        ),
      );
      const winnerIndex = results.findIndex((result) => result.status === "fulfilled");
      expect(winnerIndex).toBeGreaterThanOrEqual(0);
      expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
      expect(results.filter((result) => result.status === "rejected")).toHaveLength(1);

      const winnerDocument = candidates[winnerIndex]!;
      await expect(
        saveEditedMap(
          mapSaveRequestSchema.parse({
            mapId,
            expectedRevision: 1,
            expectedName: "Draft",
            name: "Stale content",
            document: candidates[1 - winnerIndex]!,
          }),
          actor,
        ),
      ).rejects.toThrow("changed after you opened it");

      await expect(
        saveEditedMap(
          mapSaveRequestSchema.parse({
            mapId,
            expectedRevision: 1,
            expectedName: "Draft",
            name: "Stale no-op",
            document: winnerDocument,
          }),
          actor,
        ),
      ).rejects.toThrow("changed after you opened it");

      const renamed = await saveEditedMap(
        mapSaveRequestSchema.parse({
          mapId,
          expectedRevision: 2,
          expectedName: "Concurrent winner",
          name: "Renamed draft",
          document: winnerDocument,
        }),
        actor,
      );
      expect(renamed).toMatchObject({ revision: 2, written: false });

      await expect(
        saveEditedMap(
          mapSaveRequestSchema.parse({
            mapId,
            expectedRevision: 2,
            expectedName: "Concurrent winner",
            name: "Stale rename",
            document: winnerDocument,
          }),
          actor,
        ),
      ).rejects.toThrow("changed after you opened it");

      const current = await db
        .select({ name: maps.name, currentRevision: maps.currentRevision })
        .from(maps)
        .where(eq(maps.id, mapId))
        .get();
      const revisions = await db
        .select({ revision: mapRevisions.revision })
        .from(mapRevisions)
        .where(and(eq(mapRevisions.mapId, mapId), eq(mapRevisions.revision, 2)))
        .all();

      expect(current).toEqual({ name: "Renamed draft", currentRevision: 2 });
      expect(revisions).toEqual([{ revision: 2 }]);
    } finally {
      vi.restoreAllMocks();
      if (mapId) await db.delete(maps).where(eq(maps.id, mapId));
      await db.delete(user).where(eq(user.id, userId));
    }
  });

  it("returns to the revision that already holds a saved board, rank and all", async () => {
    serveAssets();
    const userId = `map-revert-${crypto.randomUUID()}`;
    const actor = actorFromRole(userId, "user");
    let mapId: string | undefined;
    try {
      await db.insert(user).values({
        id: userId,
        name: "Map maker",
        nameKey: userId,
        email: `${userId}@example.com`,
        emailVerified: true,
        updatedAt: new Date(),
      });
      const revise = (expectedRevision: number, document: AwbrnMapDocument) =>
        saveEditedMap(
          mapSaveRequestSchema.parse({
            mapId,
            expectedRevision,
            expectedName: "Draft",
            name: "Draft",
            document,
          }),
          actor,
        );

      ({ mapId } = await saveEditedMap(
        mapSaveRequestSchema.parse({ name: "Draft", document: draft() }),
        actor,
      ));
      await db
        .update(mapRevisions)
        .set({ rank: "A" })
        .where(and(eq(mapRevisions.mapId, mapId), eq(mapRevisions.revision, 1)));
      await expect(revise(1, draft(2))).resolves.toMatchObject({ revision: 2, written: true });

      await expect(revise(2, draft())).resolves.toEqual({ mapId, revision: 1, written: false });

      const current = await db
        .select({ currentRevision: maps.currentRevision, rank: mapRevisions.rank })
        .from(maps)
        .innerJoin(
          mapRevisions,
          and(eq(mapRevisions.mapId, maps.id), eq(mapRevisions.revision, maps.currentRevision)),
        )
        .where(eq(maps.id, mapId))
        .get();
      expect(current).toEqual({ currentRevision: 1, rank: "A" });

      await expect(revise(1, draft(3))).resolves.toEqual({ mapId, revision: 3, written: true });
    } finally {
      vi.restoreAllMocks();
      if (mapId) await db.delete(maps).where(eq(maps.id, mapId));
      await db.delete(user).where(eq(user.id, userId));
    }
  });
});

/** A board told apart from the rest by where its one wood stands. */
function woodAt(position: number): AwbrnMapDocument {
  const board = draft();
  board.terrain[position] = 3;
  return board;
}

describe("a map credited to a name past any limit", () => {
  // Longer than the schema a stored map is read back with allows.
  const LONG = "x".repeat(400);

  it("is cut to fit as AWBW's map is imported, and still reads back", async () => {
    serveAssets();
    const data = awbwMapDataSchema.parse(map178597);
    let ref: { mapId: string; revision: number } | undefined;
    try {
      ref = await storeAwbwMap(990100, { ...data, Name: LONG, Author: LONG });

      await expect(loadMapRevision(ref)).resolves.toMatchObject({
        metadata: { name: LONG.slice(0, MAP_NAME_MAX), author: LONG.slice(0, MAP_AUTHOR_MAX) },
      });
    } finally {
      vi.restoreAllMocks();
      if (ref) await db.delete(maps).where(eq(maps.id, ref.mapId));
    }
  });

  it("is cut to fit as a player saves one, and still reads back", async () => {
    serveAssets();
    const userId = `map-credit-${crypto.randomUUID()}`;
    let mapId: string | undefined;
    try {
      await db.insert(user).values({
        id: userId,
        name: LONG,
        nameKey: userId,
        email: `${userId}@example.com`,
        emailVerified: true,
        updatedAt: new Date(),
      });
      ({ mapId } = await saveEditedMap(
        mapSaveRequestSchema.parse({ name: "Draft", document: draft() }),
        actorFromRole(userId, "user"),
      ));

      await expect(loadMapRevision({ mapId, revision: 1 })).resolves.toMatchObject({
        metadata: { author: LONG.slice(0, MAP_AUTHOR_MAX) },
      });
    } finally {
      vi.restoreAllMocks();
      if (mapId) await db.delete(maps).where(eq(maps.id, mapId));
      await db.delete(user).where(eq(user.id, userId));
    }
  });
});

describe("map quotas", () => {
  const hour = 60 * 60 * 1000;

  async function author(prefix: string) {
    const userId = `${prefix}-${crypto.randomUUID()}`;
    await db.insert(user).values({
      id: userId,
      name: "Map maker",
      nameKey: userId,
      email: `${userId}@example.com`,
      emailVerified: true,
      updatedAt: new Date(),
    });
    return { userId, actor: actorFromRole(userId, "user") };
  }

  /** Maps the account already wrote, each with as many revisions as asked. */
  async function seedMaps(
    userId: string | null,
    count: number,
    { age, revisions = 1 }: { age: number; revisions?: number },
  ): Promise<string[]> {
    const at = new Date(Date.now() - age);
    const ids = Array.from({ length: count }, () => `quota${crypto.randomUUID().slice(0, 8)}`);
    for (const id of ids) {
      await db.batch([
        db.insert(maps).values({
          id,
          name: id,
          author: "Map maker",
          authorUserId: userId,
          currentRevision: 1,
          createdAt: at,
          updatedAt: at,
        }),
        ...Array.from({ length: revisions }, (_, index) =>
          db.insert(mapRevisions).values({
            mapId: id,
            revision: index + 1,
            contentHash: `hash-${id}-${index}`,
            width: 5,
            height: 5,
            playerCount: 0,
            propertySignature: "",
            unitSignature: "",
            createdAt: at,
            lastSeenAt: at,
          }),
        ),
      ]);
    }
    return ids;
  }

  async function mapsBy(userId: string): Promise<number> {
    return db.$count(maps, eq(maps.authorUserId, userId));
  }

  const create = (actor: Actor, document: AwbrnMapDocument) =>
    saveEditedMap(mapSaveRequestSchema.parse({ name: "Draft", document }), actor);

  const revise = (actor: Actor, mapId: string, document: AwbrnMapDocument, expectedRevision = 1) =>
    saveEditedMap(
      mapSaveRequestSchema.parse({
        mapId,
        expectedRevision,
        expectedName: "Draft",
        name: "Draft",
        document,
      }),
      actor,
    );

  const totalReason = `An account may keep ${MAP_QUOTA.maps} maps, and you have that many. Open one of your maps and revise it instead.`;
  // The seeded writes are an hour old, so a place comes back in 23 hours.
  const newMapsReason = `You have started ${MAP_QUOTA.newMapsPerDay} new maps in the last day, the most an account may. You can start another in about 23 hours.`;
  const revisionsReason = `You have saved ${MAP_QUOTA.revisionsPerDay} boards in the last day, the most an account may. You can save again in about 23 hours.`;
  const refusal = (reason: string) => MAP_SAVE_REFUSALS.limit + reason;

  /** Whether the bucket holds the picture of a board, which a refused save never draws. */
  const drawn = async (board: AwbrnMapDocument) =>
    (await env.CONTENT.head(
      mapScreenshotKey(canonicalizeMapDocument(board).contentHash, "full"),
    )) !== null;

  it("refuses a map past the author's total before drawing it, counting only their maps", async () => {
    serveAssets();
    const { userId, actor } = await author("map-quota-total");
    const { userId: otherId } = await author("map-quota-other");
    try {
      await seedMaps(userId, MAP_QUOTA.maps - 1, { age: 30 * 24 * hour });
      await seedMaps(otherId, 2, { age: 30 * 24 * hour });

      await expect(create(actor, woodAt(1))).resolves.toMatchObject({ written: true });
      expect(await mapsBy(userId)).toBe(MAP_QUOTA.maps);

      // The editor is told as it opens, and a revision still has room.
      await expect(mapQuotaNotice(userId, true)).resolves.toBe(totalReason);
      await expect(mapQuotaNotice(userId, false)).resolves.toBeNull();

      const refused = await create(actor, woodAt(2)).catch((error: unknown) => error);
      expect(refused).toEqual(new UserFacingError(refusal(totalReason)));
      // The server function's error guard passes it on, and the editor reads it.
      const shown = pageSafeError(
        refused,
        new Request("https://awbrn.test/_serverFn/save"),
        "saveMapFn",
      );
      expect(saveFailure(shown)).toEqual({ kind: "limit", reason: totalReason });
      expect(await mapsBy(userId)).toBe(MAP_QUOTA.maps);
      // Refused before the pictures were drawn, so nothing reached the bucket.
      await expect(drawn(woodAt(2))).resolves.toBe(false);
    } finally {
      vi.restoreAllMocks();
      await db.delete(maps).where(inArray(maps.authorUserId, [userId, otherId]));
      await db.delete(user).where(inArray(user.id, [userId, otherId]));
    }
  });

  it("still counts a map a moderator hid against the author's total", async () => {
    const { userId } = await author("map-quota-hidden");
    try {
      const [hidden] = await seedMaps(userId, MAP_QUOTA.maps, { age: 30 * 24 * hour });
      await db.update(maps).set({ hiddenAt: new Date() }).where(eq(maps.id, hidden!));

      await expect(mapQuotaNotice(userId, true)).resolves.toBe(totalReason);
    } finally {
      await db.delete(maps).where(eq(maps.authorUserId, userId));
      await db.delete(user).where(eq(user.id, userId));
    }
  });

  it("counts only the last day's new maps against the daily cap", async () => {
    serveAssets();
    const { userId, actor } = await author("map-quota-daily");
    try {
      await seedMaps(userId, MAP_QUOTA.newMapsPerDay - 1, { age: hour });
      // Older than the day the cap looks back over.
      await seedMaps(userId, 3, { age: MAP_QUOTA.windowMs + hour });

      await expect(create(actor, woodAt(1))).resolves.toMatchObject({ written: true });
      await expect(create(actor, woodAt(2))).rejects.toThrow(refusal(newMapsReason));
      expect(await mapsBy(userId)).toBe(MAP_QUOTA.newMapsPerDay + 3);
    } finally {
      vi.restoreAllMocks();
      await db.delete(maps).where(eq(maps.authorUserId, userId));
      await db.delete(user).where(eq(user.id, userId));
    }
  });

  it("refuses a board past the day's writes, but not a board the map already holds", async () => {
    serveAssets();
    const { userId, actor } = await author("map-quota-revisions");
    try {
      const { mapId } = await create(actor, woodAt(1));
      // One revision written above; the seeded map leaves the day one short.
      await seedMaps(userId, 1, { age: hour, revisions: MAP_QUOTA.revisionsPerDay - 2 });
      // Revisions older than the day do not count.
      await seedMaps(userId, 1, { age: MAP_QUOTA.windowMs + hour, revisions: 5 });

      await expect(revise(actor, mapId, woodAt(2))).resolves.toMatchObject({
        revision: 2,
        written: true,
      });
      await expect(revise(actor, mapId, woodAt(3), 2)).rejects.toThrow(refusal(revisionsReason));
      await expect(create(actor, woodAt(4))).rejects.toThrow(refusal(revisionsReason));
      // Refused before the pictures were drawn, a revision as much as a map.
      await expect(drawn(woodAt(3))).resolves.toBe(false);
      // Returning to a board it holds writes nothing, so it spends nothing.
      await expect(revise(actor, mapId, woodAt(1), 2)).resolves.toEqual({
        mapId,
        revision: 1,
        written: false,
      });
      expect(await db.$count(mapRevisions, eq(mapRevisions.mapId, mapId))).toBe(2);
    } finally {
      vi.restoreAllMocks();
      await db.delete(maps).where(eq(maps.authorUserId, userId));
      await db.delete(user).where(eq(user.id, userId));
    }
  });

  it("logs a new map not written for any other reason, and the editor offers a retry", async () => {
    serveAssets();
    // An account with no row: the write selects its map from the account, so
    // nothing lands, and the account holds no maps to be over its quota.
    const actor = actorFromRole(`map-quota-gone-${crypto.randomUUID()}`, "user");
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const failed = await create(actor, woodAt(5)).catch((error: unknown) => error);
      const shown = pageSafeError(
        failed,
        new Request("https://awbrn.test/_serverFn/save"),
        "saveMapFn",
      );
      expect(shown).toEqual(new Error(SERVER_FAILURE_MESSAGE));
      expect(logged).toHaveBeenCalledWith(
        "Server function saveMapFn failed:",
        new Error("the map could not be saved; try again"),
        expect.anything(),
      );
      expect(saveFailure(shown)).toEqual({ kind: "failed" });
    } finally {
      vi.restoreAllMocks();
    }
  });

  it("lets one of two new maps sent at once take the last place", async () => {
    serveAssets();
    const { userId, actor } = await author("map-quota-race");
    try {
      await seedMaps(userId, MAP_QUOTA.maps - 1, { age: 30 * 24 * hour });

      const results = await Promise.allSettled([
        create(actor, woodAt(1)),
        create(actor, woodAt(2)),
        create(actor, woodAt(3)),
      ]);

      expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
      for (const result of results) {
        if (result.status === "rejected")
          expect(result.reason).toEqual(new UserFacingError(refusal(totalReason)));
      }
      expect(await mapsBy(userId)).toBe(MAP_QUOTA.maps);
    } finally {
      vi.restoreAllMocks();
      await db.delete(maps).where(eq(maps.authorUserId, userId));
      await db.delete(user).where(eq(user.id, userId));
    }
  });

  it("lets one of two revisions sent at once take the day's last write", async () => {
    serveAssets();
    const { userId, actor } = await author("map-quota-revision-race");
    try {
      const first = await create(actor, woodAt(1));
      const second = await create(actor, woodAt(2));
      await seedMaps(userId, 1, { age: hour, revisions: MAP_QUOTA.revisionsPerDay - 3 });

      const results = await Promise.allSettled([
        revise(actor, first.mapId, woodAt(3)),
        revise(actor, second.mapId, woodAt(4)),
      ]);

      expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
      const rejected = results.find((result) => result.status === "rejected");
      expect(rejected?.reason).toEqual(new UserFacingError(refusal(revisionsReason)));
    } finally {
      vi.restoreAllMocks();
      await db.delete(maps).where(eq(maps.authorUserId, userId));
      await db.delete(user).where(eq(user.id, userId));
    }
  });
});

describe("refusing a saved board", () => {
  const request = new Request("https://awbrn.test/_serverFn/save");
  const actor = actorFromRole("map-refusal", "user");

  /** What the editor makes of a failure once the server function's guard has passed it on. */
  function seenByEditor(error: unknown) {
    return saveFailure(pageSafeError(error, request, "saveMapFn"));
  }

  it("tells the editor why the request schema turned the board down", () => {
    const tiny = { ...draft(), width: 2, height: 2, terrain: [1, 1, 1, 1] };
    let refusal: unknown;
    try {
      parseMapSaveRequest({ name: "Tiny", document: tiny });
    } catch (error) {
      refusal = error;
    }

    expect(seenByEditor(refusal)).toEqual({
      kind: "refused",
      reason: "a board is at least 5 tiles on a side",
    });
  });

  it("tells the editor why the engine turned the board down", async () => {
    const stranger = {
      ...draft(),
      units: [{ position: [0, 0], unit: "Zeppelin", faction: "OS", hp: 10 }],
    };
    const refusal = await saveEditedMap(
      mapSaveRequestSchema.parse({ name: "Stranger", document: stranger }),
      actor,
    ).catch((error: unknown) => error);

    expect(seenByEditor(refusal)).toEqual({
      kind: "refused",
      reason: "invalid map: unknown unit kind 'Zeppelin'",
    });
  });

  it("keeps an engine crash from reading as a refused board, and logs it", () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const crash = new WebAssembly.RuntimeError("unreachable");

      expect(boardRefusal(crash)).toBeNull();
      expect(boardRefusal(new Error("D1_ERROR: no such table: maps"))).toBeNull();
      const shown = pageSafeError(crash, request, "saveMapFn");
      expect(shown).toEqual(new Error(SERVER_FAILURE_MESSAGE));
      expect(saveFailure(shown)).toEqual({ kind: "failed" });
      expect(logged).toHaveBeenCalledOnce();
    } finally {
      vi.restoreAllMocks();
    }
  });
});
