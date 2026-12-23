import { env } from "cloudflare:workers";
import { drizzle } from "drizzle-orm/d1";
import { and, asc, desc, eq, exists, gt, inArray, isNull, lt, max, or, sql } from "drizzle-orm";
import { awbwRequesterKey, fetchAwbwMapData } from "#/awbw/awbw.server.ts";
import type { AwbwMapData } from "#/awbw/schemas.ts";
import type { BatchItem } from "drizzle-orm/batch";
import type { Actor } from "#/auth/actor.ts";
import { mapRevisions, maps, mapSources, mapTags, moderationActions, user } from "#/db/global.ts";
import { moderationEntry } from "#/moderation/moderation.server.ts";
import { mapEditGrant, mapHideGrant, mapRankGrant, mapTagGrant } from "./map_authz.ts";
import { generateMapId } from "./map_id.ts";
import { getFactionByCode } from "#/factions.ts";
import { awbrnMapDocumentSchema, importedMapDocumentSchema } from "./map_document.ts";
import type { AwbrnMapDocument, ImportedMapDocument } from "./map_document.ts";
import { catalogFilterConditions, catalogRankPlace } from "./map_catalog_query.ts";
import { publicMapAuthor, publicMapName } from "./hidden_map.ts";
import type {
  MapCatalogEntry,
  MapCatalogRequest,
  MapCatalogResponse,
  MapRank,
  MapRef,
  MapSourceKind,
  MapSaveRequest,
  MapSaveResult,
  MapTag,
} from "./schemas.ts";
import { MAP_AUTHOR_MAX, MAP_NAME_MAX, MAP_SAVE_REFUSALS } from "./schemas.ts";
import { MAP_QUOTA, mapQuotaLimit, mapQuotaReason, type MapQuotaUsage } from "#/content_quotas.ts";
import { UserFacingError } from "#/user_facing_error.ts";
import { normalizeCaughtError } from "#/matches/match_protocol.ts";
import { fitHumanText, humanTextProblem } from "#/utils/human_text.ts";
import { normalizeMapCatalogFilters, sortMapTags } from "./map_taxonomy.ts";
import {
  decodeMapCatalogCursor,
  encodeMapCatalogCursor,
  MAP_CATALOG_PAGE_SIZE,
  mapSearchPattern,
  normalizeMapSearch,
} from "./map_catalog.ts";
import {
  canonicalizeAwbwMap,
  canonicalizeMapDocument,
  mapSlotFactionCodes,
  renderFullMapScreenshotPng,
  renderSmallMapScreenshotPng,
} from "#/server_wasm.ts";
import {
  MAP_SCREENSHOT_CACHE_CONTROL,
  MAP_SCREENSHOT_CONTENT_TYPE,
  MAP_SCREENSHOT_KINDS,
  mapScreenshotKey,
  mapScreenshotPath,
  type MapScreenshotKind,
} from "./map_screenshot.ts";

const db = drizzle(env.DB, {
  schema: { maps, mapSources, mapRevisions, mapTags, moderationActions, user },
});

export async function importAwbwMap(sourceMapId: number, requester: string): Promise<MapRef> {
  if (!Number.isSafeInteger(sourceMapId) || sourceMapId <= 0)
    throw new UserFacingError("Invalid AWBW map id");
  const existing = await findAwbwMap(sourceMapId);
  if (existing) return existing;

  return storeAwbwMap(sourceMapId, await fetchAwbwMapData(sourceMapId, requester));
}

/** The name to list an AWBW map under: its own, fitted, or its number if that leaves nothing. */
export function awbwMapName(name: string, sourceMapId: number): string {
  const fitted = fitHumanText(name, MAP_NAME_MAX);
  return humanTextProblem(fitted, { max: MAP_NAME_MAX }) === null
    ? fitted
    : `AWBW map #${sourceMapId}`;
}

/** Fitted, since neither an AWBW name nor a display name has a length limit. */
export function mapAuthorLine(name: string): string {
  return fitHumanText(name, MAP_AUTHOR_MAX) || "Unknown";
}

/**
 * Put an AWBW map that is already in hand in the catalog.
 *
 * The board is stored as it stands, so the caller decides where the data comes
 * from: the live AWBW site, or a file held in the repository.
 */
export async function storeAwbwMap(sourceMapId: number, data: AwbwMapData): Promise<MapRef> {
  const existing = await findAwbwMap(sourceMapId);
  if (existing) return existing;

  const imported = importedMapDocumentSchema.parse(
    canonicalizeAwbwMap({
      ...data,
      Name: awbwMapName(data.Name, sourceMapId),
      Author: mapAuthorLine(data.Author),
    }),
  );
  const { document } = imported;
  const mapId = generateMapId();
  const now = new Date();
  await env.CONTENT.put(
    contentKey(imported.contentHash),
    JSON.stringify({
      width: document.width,
      height: document.height,
      terrain: document.terrain,
      units: document.units,
    }),
    { httpMetadata: { contentType: "application/json" } },
  );
  await storeMapScreenshots(imported);

  try {
    await db.batch([
      db.insert(maps).values({
        id: mapId,
        name: document.metadata.name,
        author: document.metadata.author,
        currentRevision: 1,
        createdAt: now,
        updatedAt: now,
      }),
      db.insert(mapSources).values({ mapId, source: "awbw", sourceMapId }),
      db.insert(mapRevisions).values({
        mapId,
        revision: 1,
        contentHash: imported.contentHash,
        width: document.width,
        height: document.height,
        playerCount: document.metadata.player_count,
        propertySignature: imported.propertySignature,
        unitSignature: imported.unitSignature,
        createdAt: now,
        lastSeenAt: now,
      }),
    ]);
    return { mapId, revision: 1 };
  } catch (error) {
    const raced = await findAwbwMap(sourceMapId);
    if (raced) return raced;
    throw error;
  }
}

/**
 * The refusal the engine gave a board, or null when what it threw was not
 * one.
 *
 * The engine turns a board down with a 4xx error saying why, which is for
 * the player who drew it. A trap ("unreachable") or anything else thrown is
 * the server's own failure, and is left for the server function's error
 * guard to log.
 */
export function boardRefusal(cause: unknown): UserFacingError | null {
  const { message, httpStatus } = normalizeCaughtError(cause).error;
  return httpStatus < 500 ? new UserFacingError(MAP_SAVE_REFUSALS.board + message) : null;
}

/**
 * Keep a map a player drew, as a new map or as another revision of one.
 *
 * A revision is content, so writing one is what an edit produces: the rank the
 * old revision earned stays with the old revision, and the new one starts
 * unranked. The map itself keeps its identity, its author, and its tags.
 *
 * A board the map already holds as a revision writes nothing: that revision
 * becomes current again, with the rank it earned.
 */
export async function saveEditedMap(request: MapSaveRequest, actor: Actor): Promise<MapSaveResult> {
  let canonical;
  try {
    canonical = canonicalizeMapDocument({
      ...request.document,
      metadata: { ...request.document.metadata },
    });
  } catch (cause) {
    throw boardRefusal(cause) ?? cause;
  }
  const imported = importedMapDocumentSchema.parse(canonical);
  const now = new Date();
  const author = await mapAuthorName(actor);

  if (request.mapId === undefined) {
    const mapId = generateMapId();
    // Read before the pictures are drawn, so a refused save spends no render;
    // the write below counts again, which is what holds against a race.
    const refusal = await mapQuotaRefusal(actor.userId, true, now);
    if (refusal) throw refusal;
    await storeMapRevisionContent(imported);
    const [mapInsert] = await db.batch([
      db.insert(maps).select(
        db
          .select({
            id: sql<string>`${mapId}`.as("id"),
            name: sql<string>`${request.name}`.as("name"),
            author: sql<string>`${author}`.as("author"),
            authorUserId: user.id,
            currentRevision: sql<number>`1`.as("currentRevision"),
            // An insert built from a select fills the table's columns in
            // declaration order, so every one of them has to be here.
            hiddenAt: sql<null>`NULL`.as("hiddenAt"),
            createdAt: sql<Date>`${sql.param(now, maps.createdAt)}`.as("createdAt"),
            updatedAt: sql<Date>`${sql.param(now, maps.updatedAt)}`.as("updatedAt"),
          })
          .from(user)
          .where(and(eq(user.id, actor.userId), mapQuotaRoom(actor.userId, true, now))),
      ),
      // Written from the map row, so it lands only when the map did.
      db.insert(mapRevisions).select(
        db
          .select(revisionColumns(imported, 1, now))
          .from(maps)
          .where(eq(maps.id, mapId)),
      ),
    ]);
    if (mapInsert.meta.changes !== 1) {
      const raced = await mapQuotaRefusal(actor.userId, true, now);
      if (raced) throw raced;
      // The write did not land for a reason the server cannot name, so it is
      // logged, and the editor offers another try.
      // Not a refusal: the server's own failure.
      throw new Error("the map could not be saved; try again");
    }
    return { mapId, revision: 1, written: true };
  }

  const held = await db
    .select({
      mapId: maps.id,
      authorUserId: maps.authorUserId,
      name: maps.name,
      currentRevision: maps.currentRevision,
    })
    .from(maps)
    .where(eq(maps.id, request.mapId))
    .get();
  if (!held) throw new UserFacingError(MAP_SAVE_REFUSALS.missing);
  if (mapEditGrant(held, actor) === null) throw new UserFacingError(MAP_SAVE_REFUSALS.forbidden);
  if (held.currentRevision !== request.expectedRevision || held.name !== request.expectedName) {
    throw new UserFacingError(MAP_SAVE_REFUSALS.changed);
  }

  const sameBoard = await db
    .select({ revision: mapRevisions.revision })
    .from(mapRevisions)
    .where(
      and(
        eq(mapRevisions.mapId, request.mapId),
        eq(mapRevisions.contentHash, imported.contentHash),
      ),
    )
    .get();
  if (sameBoard) {
    // The name can still have changed, and that is not content.
    const updated = await db
      .update(maps)
      .set({ name: request.name, currentRevision: sameBoard.revision, updatedAt: now })
      .where(
        and(
          eq(maps.id, request.mapId),
          eq(maps.currentRevision, request.expectedRevision),
          eq(maps.name, request.expectedName),
        ),
      )
      .run();
    if (updated.meta.changes !== 1) {
      throw new UserFacingError(MAP_SAVE_REFUSALS.changed);
    }
    return { mapId: request.mapId, revision: sameBoard.revision, written: false };
  }

  // A restore can leave the current revision below the latest one.
  const latest = await db
    .select({ revision: max(mapRevisions.revision) })
    .from(mapRevisions)
    .where(eq(mapRevisions.mapId, request.mapId))
    .get();
  const revision = (latest?.revision ?? 0) + 1;
  const refusal = await mapQuotaRefusal(actor.userId, false, now);
  if (refusal) throw refusal;
  await storeMapRevisionContent(imported);
  const [revisionInsert, updateResult] = await db.batch([
    db
      .insert(mapRevisions)
      .select(
        db
          .select(revisionColumns(imported, revision, now))
          .from(maps)
          .where(
            and(
              eq(maps.id, request.mapId),
              eq(maps.currentRevision, request.expectedRevision),
              eq(maps.name, request.expectedName),
              mapQuotaRoom(actor.userId, false, now),
            ),
          ),
      )
      .onConflictDoNothing({ target: [mapRevisions.mapId, mapRevisions.revision] }),
    db
      .update(maps)
      .set({ name: request.name, currentRevision: revision, updatedAt: now })
      .where(
        and(
          eq(maps.id, request.mapId),
          eq(maps.currentRevision, request.expectedRevision),
          eq(maps.name, request.expectedName),
          exists(
            db
              .select({ revision: mapRevisions.revision })
              .from(mapRevisions)
              .where(
                and(
                  eq(mapRevisions.mapId, request.mapId),
                  eq(mapRevisions.revision, revision),
                  eq(mapRevisions.contentHash, imported.contentHash),
                ),
              ),
          ),
        ),
      ),
  ]);

  if (updateResult.meta.changes !== 1) {
    // The revision is refused for the quota or for a change since the editor
    // opened. Only the quota is worth telling apart: it is not a conflict a
    // reload would settle.
    if (revisionInsert.meta.changes === 0) {
      const raced = await mapQuotaRefusal(actor.userId, false, now);
      if (raced) throw raced;
    }
    throw new UserFacingError(MAP_SAVE_REFUSALS.changed);
  }

  return { mapId: request.mapId, revision, written: true };
}

/**
 * The three counts the map quotas read, for one account as of `now`.
 *
 * Revisions are counted through the map that holds them, which counts the
 * account's own writes: only a map's author writes its revisions.
 */
function mapQuotaCounts(userId: string, now: Date) {
  const since = new Date(now.getTime() - MAP_QUOTA.windowMs);
  return {
    maps: sql<number>`(
      SELECT count(*) FROM maps quota_map WHERE quota_map.authorUserId = ${userId}
    )`,
    newMapsToday: sql<number>`(
      SELECT count(*) FROM maps quota_map
      WHERE quota_map.authorUserId = ${userId}
        AND quota_map.createdAt > ${sql.param(since, maps.createdAt)}
    )`,
    revisionsToday: sql<number>`(
      SELECT count(*) FROM map_revisions quota_revision
      INNER JOIN maps quota_map ON quota_map.id = quota_revision.mapId
      WHERE quota_map.authorUserId = ${userId}
        AND quota_revision.createdAt > ${sql.param(since, mapRevisions.createdAt)}
    )`,
  };
}

/**
 * Whether the account has room for one more save, as a condition on a write.
 *
 * It sits in the write's own statement, so the count and the row it guards
 * land in one transaction and two saves sent at once cannot both pass.
 */
function mapQuotaRoom(userId: string, isNewMap: boolean, now: Date) {
  const counts = mapQuotaCounts(userId, now);
  const revisions = sql`${counts.revisionsToday} < ${MAP_QUOTA.revisionsPerDay}`;
  return isNewMap
    ? and(
        sql`${counts.maps} < ${MAP_QUOTA.maps}`,
        sql`${counts.newMapsToday} < ${MAP_QUOTA.newMapsPerDay}`,
        revisions,
      )
    : revisions;
}

async function mapQuotaUsage(userId: string, now: Date): Promise<MapQuotaUsage> {
  const counts = mapQuotaCounts(userId, now);
  const since = new Date(now.getTime() - MAP_QUOTA.windowMs);
  const row = await db
    .select({
      maps: counts.maps.mapWith(Number),
      newMapsToday: counts.newMapsToday.mapWith(Number),
      revisionsToday: counts.revisionsToday.mapWith(Number),
      oldestNewMapToday: sql<number | null>`(
        SELECT min(quota_map.createdAt) FROM maps quota_map
        WHERE quota_map.authorUserId = ${userId}
          AND quota_map.createdAt > ${sql.param(since, maps.createdAt)}
      )`,
      oldestRevisionToday: sql<number | null>`(
        SELECT min(quota_revision.createdAt) FROM map_revisions quota_revision
        INNER JOIN maps quota_map ON quota_map.id = quota_revision.mapId
        WHERE quota_map.authorUserId = ${userId}
          AND quota_revision.createdAt > ${sql.param(since, mapRevisions.createdAt)}
      )`,
    })
    .from(user)
    .where(eq(user.id, userId))
    .get();
  // Timestamps are kept as whole seconds.
  const asDate = (seconds: number | null | undefined) =>
    seconds === null || seconds === undefined ? null : new Date(seconds * 1000);
  return {
    maps: row?.maps ?? 0,
    newMapsToday: row?.newMapsToday ?? 0,
    revisionsToday: row?.revisionsToday ?? 0,
    oldestNewMapToday: asDate(row?.oldestNewMapToday),
    oldestRevisionToday: asDate(row?.oldestRevisionToday),
  };
}

/**
 * Why the account has no room for a save, or null when it has room.
 *
 * The editor asks this as it opens, so a player at a limit learns it before
 * drawing a board they cannot keep.
 */
export async function mapQuotaNotice(
  userId: string,
  isNewMap: boolean,
  now = new Date(),
): Promise<string | null> {
  const usage = await mapQuotaUsage(userId, now);
  const limit = mapQuotaLimit(usage, isNewMap);
  return limit === null ? null : mapQuotaReason(limit, usage, now);
}

/** The refusal for a save the account has no room for, or null when it fits. */
async function mapQuotaRefusal(
  userId: string,
  isNewMap: boolean,
  now: Date,
): Promise<UserFacingError | null> {
  const reason = await mapQuotaNotice(userId, isNewMap, now);
  return reason === null ? null : new UserFacingError(MAP_SAVE_REFUSALS.limit + reason);
}

/**
 * The name a map is credited to.
 *
 * It is read from the account and not from the document, because the document
 * is written in the browser: a player could otherwise sign somebody else's
 * name to a map.
 */
async function mapAuthorName(actor: Actor): Promise<string> {
  const row = await db
    .select({ name: user.name })
    .from(user)
    .where(eq(user.id, actor.userId))
    .get();
  return mapAuthorLine(row?.name ?? "");
}

/**
 * The row one revision is recorded as, selected from the map it belongs to.
 *
 * An insert built from a select fills the table's columns in declaration
 * order, so every one of them is here and in that order.
 */
function revisionColumns(imported: ImportedMapDocument, revision: number, now: Date) {
  const { document } = imported;
  return {
    mapId: maps.id,
    revision: sql<number>`${revision}`.as("revision"),
    contentHash: sql<string>`${imported.contentHash}`.as("contentHash"),
    width: sql<number>`${document.width}`.as("width"),
    height: sql<number>`${document.height}`.as("height"),
    playerCount: sql<number>`${document.metadata.player_count}`.as("playerCount"),
    propertySignature: sql<string>`${imported.propertySignature}`.as("propertySignature"),
    unitSignature: sql<string>`${imported.unitSignature}`.as("unitSignature"),
    rank: sql<null>`NULL`.as("rank"),
    createdAt: sql<Date>`${sql.param(now, mapRevisions.createdAt)}`.as("createdAt"),
    lastSeenAt: sql<Date>`${sql.param(now, mapRevisions.lastSeenAt)}`.as("lastSeenAt"),
  };
}

/**
 * Put the document and both of its pictures in the bucket.
 *
 * Everything here is keyed by the content hash, so writing the same board
 * twice writes the same bytes to the same places. The database is only touched
 * once this has finished, which is what makes a failed save safe to retry.
 */
async function storeMapRevisionContent(imported: ImportedMapDocument): Promise<void> {
  const { document } = imported;
  await env.CONTENT.put(
    contentKey(imported.contentHash),
    JSON.stringify({
      width: document.width,
      height: document.height,
      terrain: document.terrain,
      units: document.units,
    }),
    { httpMetadata: { contentType: "application/json" } },
  );
  await storeMapScreenshots(imported);
}

/** How each picture of a map is drawn. */
const MAP_SCREENSHOT_RENDERERS: Record<
  MapScreenshotKind,
  (document: AwbrnMapDocument) => Uint8Array | Promise<Uint8Array>
> = {
  full: renderFullMapScreenshotPng,
  small: renderSmallMapScreenshotPng,
};

/**
 * Draw both pictures of the map and store them beside its document.
 *
 * A picture that cannot be stored fails the import. Nothing is written to the
 * database until both are in the bucket, so a map is never recorded without
 * its pictures, and the caller can import it again to try once more. Storing
 * them first is what makes that retry safe: both keys name the content hash,
 * so a second attempt rewrites the same bytes to the same places.
 */
async function storeMapScreenshots(imported: ImportedMapDocument): Promise<void> {
  await Promise.all(MAP_SCREENSHOT_KINDS.map((kind) => storeMapScreenshot(imported, kind)));
}

async function storeMapScreenshot(
  imported: ImportedMapDocument,
  kind: MapScreenshotKind,
): Promise<void> {
  try {
    const png = await MAP_SCREENSHOT_RENDERERS[kind](imported.document);
    await env.CONTENT.put(mapScreenshotKey(imported.contentHash, kind), png, {
      httpMetadata: {
        contentType: MAP_SCREENSHOT_CONTENT_TYPE,
        cacheControl: MAP_SCREENSHOT_CACHE_CONTROL,
      },
    });
  } catch (error) {
    // Not a refusal: the storage failure is ours.
    throw new Error(`could not store the ${kind} picture of the map ${imported.contentHash}`, {
      cause: error,
    });
  }
}

/**
 * The faction each of a map's seats starts with.
 *
 * The map crate decides this and the ids come from the generated catalog, so
 * nothing here names a faction. There are as many as the map has seats: a seat
 * the map does not name takes a faction the map leaves free, which is what
 * keeps every seat on its own faction.
 */
export function mapSlotFactionIds(document: AwbrnMapDocument): number[] {
  return mapSlotFactionCodes(document).map((code) => {
    const faction = getFactionByCode(code);
    // Not a refusal: the engine and the catalog disagree.
    if (!faction) throw new Error(`the map names a faction the catalog does not hold: ${code}`);
    return faction.id;
  });
}

export async function loadMapRevision({ mapId, revision }: MapRef) {
  const row = await db
    .select({
      contentHash: mapRevisions.contentHash,
      playerCount: mapRevisions.playerCount,
      // A match reads its board by revision, hidden map or not, so the
      // document carries the public name (see `hidden_map.ts`).
      name: publicMapName(),
      author: publicMapAuthor(),
    })
    .from(mapRevisions)
    .innerJoin(maps, eq(maps.id, mapRevisions.mapId))
    .where(and(eq(mapRevisions.mapId, mapId), eq(mapRevisions.revision, revision)))
    .get();
  if (!row) throw new UserFacingError("Map revision not found");
  const object = await env.CONTENT.get(contentKey(row.contentHash));
  // Not a refusal: the revision row names content that storage lost.
  if (!object) throw new Error("Map content not found");
  const content = (await object.json()) as Record<string, unknown>;
  return awbrnMapDocumentSchema.parse({
    map_format: 1,
    ...content,
    metadata: { name: row.name, author: row.author, player_count: row.playerCount },
  });
}

async function findAwbwMap(sourceMapId: number): Promise<MapRef | null> {
  const row = await db
    .select({ mapId: mapSources.mapId, revision: maps.currentRevision })
    .from(mapSources)
    .innerJoin(maps, eq(maps.id, mapSources.mapId))
    .where(and(eq(mapSources.source, "awbw"), eq(mapSources.sourceMapId, sourceMapId)))
    .get();
  return row ? { mapId: row.mapId, revision: row.revision } : null;
}

function contentKey(hash: string): string {
  return `maps/doc/v1/${hash}`;
}

/**
 * A page of the catalog, best rank first and newest first within a rank.
 *
 * Every row is a map at its current revision, with the addresses of the two
 * pictures that revision was drawn into. One extra row is read to learn
 * whether a page follows this one.
 */
export async function listCatalogMaps(request: MapCatalogRequest): Promise<MapCatalogResponse> {
  const cursor = decodeMapCatalogCursor(request.cursor);
  const cursorCreatedAt = cursor ? new Date(cursor.createdAt) : null;
  const afterCursor =
    cursor && cursorCreatedAt && !Number.isNaN(cursorCreatedAt.getTime())
      ? or(
          gt(catalogRankPlace, cursor.rankPlace),
          and(
            eq(catalogRankPlace, cursor.rankPlace),
            or(
              lt(maps.createdAt, cursorCreatedAt),
              and(eq(maps.createdAt, cursorCreatedAt), lt(maps.id, cursor.mapId)),
            ),
          ),
        )
      : undefined;

  const search = normalizeMapSearch(request.search);
  // The pattern escapes the wildcards of `LIKE`, which only counts when the
  // statement says which character does the escaping.
  const pattern = search ? mapSearchPattern(search.toLowerCase()) : null;
  const matchesSearch = pattern
    ? or(
        sql`lower(${maps.name}) like ${pattern} escape '\\'`,
        sql`lower(${maps.author}) like ${pattern} escape '\\'`,
      )
    : undefined;

  const filters = normalizeMapCatalogFilters(request);

  const rows = await db
    .select({
      mapId: maps.id,
      name: maps.name,
      author: maps.author,
      authorUserId: maps.authorUserId,
      revision: maps.currentRevision,
      createdAt: maps.createdAt,
      hiddenAt: maps.hiddenAt,
      contentHash: mapRevisions.contentHash,
      width: mapRevisions.width,
      height: mapRevisions.height,
      playerCount: mapRevisions.playerCount,
      rank: mapRevisions.rank,
      rankPlace: catalogRankPlace,
      source: mapSources.source,
      sourceMapId: mapSources.sourceMapId,
    })
    .from(maps)
    .innerJoin(
      mapRevisions,
      and(eq(mapRevisions.mapId, maps.id), eq(mapRevisions.revision, maps.currentRevision)),
    )
    .leftJoin(mapSources, eq(mapSources.mapId, maps.id))
    // A hidden map is off the board, and out of every search of it.
    .where(
      and(isNull(maps.hiddenAt), afterCursor, matchesSearch, ...catalogFilterConditions(filters)),
    )
    .orderBy(asc(catalogRankPlace), desc(maps.createdAt), desc(maps.id))
    .limit(MAP_CATALOG_PAGE_SIZE + 1)
    .all();

  const hasNextPage = rows.length > MAP_CATALOG_PAGE_SIZE;
  const visibleRows = hasNextPage ? rows.slice(0, MAP_CATALOG_PAGE_SIZE) : rows;
  const lastVisibleRow = visibleRows[visibleRows.length - 1] ?? null;
  const tags = await readMapTags(visibleRows.map((row) => row.mapId));

  return {
    maps: visibleRows.map((row) => toCatalogEntry(row, tags.get(row.mapId) ?? [])),
    pageSize: MAP_CATALOG_PAGE_SIZE,
    hasNextPage,
    nextCursor:
      hasNextPage && lastVisibleRow
        ? encodeMapCatalogCursor({
            rankPlace: lastVisibleRow.rankPlace,
            createdAt: lastVisibleRow.createdAt.toISOString(),
            mapId: lastVisibleRow.mapId,
          })
        : null,
  };
}

/**
 * Put an AWBW map in the catalog and report the entry the catalog now holds.
 *
 * A map that is already held is returned as it stands, so importing the same
 * map twice is the same as looking it up.
 */
export async function importAwbwMapToCatalog(
  sourceMapId: number,
  request: Request,
): Promise<MapCatalogEntry> {
  // The import shares the AWBW queue as the network it comes from, as a
  // lookup from that network does, so more accounts buy no bigger share.
  const ref = await importAwbwMap(sourceMapId, awbwRequesterKey(request));
  const entry = await findCatalogEntry(ref);
  // Not a refusal: the import just wrote the entry.
  if (!entry) throw new Error("the imported map is not in the catalog");
  // Importing it again is not a way back onto the board.
  if (entry.hiddenAt !== null) {
    throw new UserFacingError("a moderator took this map out of the catalog");
  }
  return entry;
}

/**
 * One catalog entry, or null when no such revision is held.
 *
 * A hidden map is still found here, because this is how a match that names
 * the revision draws its board: hiding a map takes it off the catalog, not
 * out of the matches already played on it. It comes back under the public
 * name and author (see `hidden_map.ts`), since every caller of this is a
 * screen anybody can open.
 */
export async function findCatalogEntry({
  mapId,
  revision,
}: MapRef): Promise<MapCatalogEntry | null> {
  const row = await db
    .select({
      mapId: maps.id,
      name: publicMapName(),
      author: publicMapAuthor(),
      authorUserId: maps.authorUserId,
      revision: mapRevisions.revision,
      createdAt: maps.createdAt,
      hiddenAt: maps.hiddenAt,
      contentHash: mapRevisions.contentHash,
      width: mapRevisions.width,
      height: mapRevisions.height,
      playerCount: mapRevisions.playerCount,
      rank: mapRevisions.rank,
      source: mapSources.source,
      sourceMapId: mapSources.sourceMapId,
    })
    .from(mapRevisions)
    .innerJoin(maps, eq(maps.id, mapRevisions.mapId))
    .leftJoin(mapSources, eq(mapSources.mapId, maps.id))
    .where(and(eq(mapRevisions.mapId, mapId), eq(mapRevisions.revision, revision)))
    .get();

  if (!row) return null;
  const tags = await readMapTags([row.mapId]);
  return toCatalogEntry(row, tags.get(row.mapId) ?? []);
}

/**
 * One map at the revision the catalog is showing, or null when it holds none.
 *
 * A map's own page is addressed by the map and not by one of its revisions,
 * because a player linking to a map means the map. `currentRevision` is the
 * one the board lists, so the page and the board never disagree.
 */
export async function findCurrentCatalogEntry(
  mapId: string,
  viewer: Actor | null = null,
): Promise<MapCatalogEntry | null> {
  const row = await db
    .select({
      mapId: maps.id,
      name: maps.name,
      author: maps.author,
      authorUserId: maps.authorUserId,
      revision: maps.currentRevision,
      createdAt: maps.createdAt,
      hiddenAt: maps.hiddenAt,
      contentHash: mapRevisions.contentHash,
      width: mapRevisions.width,
      height: mapRevisions.height,
      playerCount: mapRevisions.playerCount,
      rank: mapRevisions.rank,
      source: mapSources.source,
      sourceMapId: mapSources.sourceMapId,
    })
    .from(maps)
    .innerJoin(
      mapRevisions,
      and(eq(mapRevisions.mapId, maps.id), eq(mapRevisions.revision, maps.currentRevision)),
    )
    .leftJoin(mapSources, eq(mapSources.mapId, maps.id))
    .where(eq(maps.id, mapId))
    .get();

  if (!row) return null;
  // A hidden map's page is gone for everybody but the moderators who can put
  // it back, so a link to it reads as a map that is not held.
  if (row.hiddenAt !== null && mapHideGrant(viewer) === null) return null;
  const tags = await readMapTags([row.mapId]);
  return toCatalogEntry(row, tags.get(row.mapId) ?? []);
}

/**
 * The tags of every named map, in vocabulary order.
 *
 * Maps with no tags are left out of the result, so read it with a default of
 * an empty list.
 */
async function readMapTags(mapIds: readonly string[]): Promise<Map<string, MapTag[]>> {
  const tags = new Map<string, MapTag[]>();
  if (mapIds.length === 0) return tags;

  const rows = await db
    .select({ mapId: mapTags.mapId, tag: mapTags.tag })
    .from(mapTags)
    .where(inArray(mapTags.mapId, [...mapIds]))
    .all();

  for (const row of rows) {
    const held = tags.get(row.mapId);
    if (held) held.push(row.tag);
    else tags.set(row.mapId, [row.tag]);
  }
  for (const [mapId, held] of tags) tags.set(mapId, sortMapTags(held));
  return tags;
}

/**
 * Give a map revision a rank, or take away the rank it holds.
 *
 * The rank names one revision and not the map, so the next revision of the
 * map starts unranked however good this one was.
 *
 * The caller has been through `requirePermission` for the role, which is
 * only half the question: nobody ranks a map they wrote, whatever role they
 * hold. The author comes back with the revision so that `mapRankGrant` gets
 * asked here, where the write is, and not only where a screen draws a
 * button.
 */
export async function setMapRevisionRank(
  { mapId, revision }: MapRef,
  rank: MapRank | null,
  moderator: { actor: Actor; reason: string },
): Promise<void> {
  const before = await db
    .select({ rank: mapRevisions.rank, authorUserId: maps.authorUserId })
    .from(mapRevisions)
    .innerJoin(maps, eq(maps.id, mapRevisions.mapId))
    .where(and(eq(mapRevisions.mapId, mapId), eq(mapRevisions.revision, revision)))
    .get();
  if (!before) throw new UserFacingError("Map revision not found");

  if (mapRankGrant({ authorUserId: before.authorUserId }, moderator.actor) === null) {
    throw new Response("Forbidden", { status: 403 });
  }

  await db.batch([
    db
      .update(mapRevisions)
      .set({ rank })
      .where(and(eq(mapRevisions.mapId, mapId), eq(mapRevisions.revision, revision))),
    db.insert(moderationActions).values(
      moderationEntry({
        actor: moderator.actor,
        action: "map.rank",
        subjectType: "map_revision",
        subjectId: `${mapId}:${revision}`,
        reason: moderator.reason,
        details: { mapId, revision, before: before.rank, after: rank },
      }),
    ),
  ]);
}

export interface SetMapTagsInput {
  mapId: string;
  tags: readonly MapTag[];
  actor: Actor;
  /** Required when the actor is not the author. Kept off the map itself. */
  reason?: string;
}

/**
 * Replace every tag on a map with the tags named here.
 *
 * The whole set is written at once, because a tag that is taken off a map and
 * a tag that is put on it are one change to the player who made it.
 */
export async function setMapTags(input: SetMapTagsInput): Promise<MapTag[]> {
  const { mapId, actor, reason } = input;
  const wanted = sortMapTags(input.tags);
  const map = await db
    .select({ id: maps.id, authorUserId: maps.authorUserId })
    .from(maps)
    .where(eq(maps.id, mapId))
    .get();
  if (!map) throw new UserFacingError("Map not found");

  const grant = mapTagGrant(map, actor);
  if (grant === null) throw new Response("Forbidden", { status: 403 });
  if (grant === "moderator" && reason === undefined) {
    throw new UserFacingError("a moderator tagging a map they do not own must give a reason");
  }

  const before = sortMapTags(
    (await db.select({ tag: mapTags.tag }).from(mapTags).where(eq(mapTags.mapId, mapId)).all()).map(
      (row) => row.tag,
    ),
  );

  const now = new Date();
  const writes: BatchItem<"sqlite">[] = [db.delete(mapTags).where(eq(mapTags.mapId, mapId))];
  if (wanted.length > 0) {
    writes.push(db.insert(mapTags).values(wanted.map((tag) => ({ mapId, tag, addedAt: now }))));
  }
  // An author tagging their own map is not moderation and is not logged.
  if (grant === "moderator") {
    writes.push(
      db.insert(moderationActions).values(
        moderationEntry({
          actor,
          action: "map.retag",
          subjectType: "map",
          subjectId: mapId,
          reason: reason ?? "",
          details: { before, after: [...wanted] },
          now,
        }),
      ),
    );
  }

  await db.batch(writes as [BatchItem<"sqlite">, ...BatchItem<"sqlite">[]]);
  return wanted;
}

export interface SetMapHiddenInput {
  mapId: string;
  hidden: boolean;
  actor: Actor;
  reason: string;
}

/**
 * Take a map out of the catalog, or put it back.
 *
 * Hiding keeps every row: a match names a map revision, and a match played
 * on a map that is hidden later still has to load its board. What goes is the
 * map's place on the board, in search, and its own page.
 *
 * The role is asked here as well as in the server function, so that a caller
 * that reaches this without the middleware is refused all the same. The
 * change and its record are one batch, which on D1 is one transaction, and
 * both are conditional on the state that was read.
 */
export async function setMapHidden(input: SetMapHiddenInput): Promise<{ hiddenAt: string | null }> {
  const { mapId, hidden, actor, reason } = input;
  if (mapHideGrant(actor) === null) throw new Response("Forbidden", { status: 403 });

  const map = await db
    .select({ id: maps.id, hiddenAt: maps.hiddenAt })
    .from(maps)
    .where(eq(maps.id, mapId))
    .get();
  if (!map) throw new Response("Map not found", { status: 404 });
  if ((map.hiddenAt !== null) === hidden) {
    throw new Response(hidden ? "Map is already hidden" : "Map is not hidden", { status: 409 });
  }

  // The column keeps whole seconds, so the answer is the time as stored.
  const now = new Date(Math.floor(Date.now() / 1000) * 1000);
  const hiddenAt = hidden ? now : null;
  const entry = moderationEntry({
    actor,
    action: hidden ? "map.hide" : "map.unhide",
    subjectType: "map",
    subjectId: mapId,
    reason,
    now,
  });
  // Both writes turn on the map still being in the state read above, so two
  // moderators acting at once get one change, one record and one 409.
  const stillAsRead = hidden ? "hiddenAt IS NULL" : "hiddenAt IS NOT NULL";
  const [, changed] = await env.DB.batch([
    env.DB.prepare(`
      INSERT INTO moderation_actions
        (id, actorUserId, action, subjectType, subjectId, reason, details, createdAt)
      SELECT ?, ?, ?, ?, ?, ?, NULL, ?
      WHERE EXISTS (SELECT 1 FROM maps WHERE id = ? AND ${stillAsRead})
    `).bind(
      entry.id,
      entry.actorUserId,
      entry.action,
      entry.subjectType,
      entry.subjectId,
      entry.reason,
      now.getTime() / 1000,
      mapId,
    ),
    env.DB.prepare(`UPDATE maps SET hiddenAt = ? WHERE id = ? AND ${stillAsRead}`).bind(
      hiddenAt === null ? null : hiddenAt.getTime() / 1000,
      mapId,
    ),
  ]);
  if (changed?.meta.changes !== 1) {
    throw new Response(hidden ? "Map is already hidden" : "Map is not hidden", { status: 409 });
  }
  return { hiddenAt: hiddenAt?.toISOString() ?? null };
}

interface CatalogRow {
  mapId: string;
  name: string;
  author: string;
  authorUserId: string | null;
  revision: number;
  createdAt: Date;
  hiddenAt: Date | null;
  contentHash: string;
  width: number;
  height: number;
  playerCount: number;
  rank: MapRank | null;
  source: MapSourceKind | null;
  sourceMapId: number | null;
}

function toCatalogEntry(row: CatalogRow, tags: MapTag[]): MapCatalogEntry {
  return {
    mapId: row.mapId,
    revision: row.revision,
    name: row.name,
    author: row.author,
    authorUserId: row.authorUserId,
    playerCount: row.playerCount,
    rank: row.rank,
    tags,
    width: row.width,
    height: row.height,
    origin:
      row.source && row.sourceMapId !== null
        ? { kind: row.source, sourceMapId: row.sourceMapId }
        : null,
    screenshot: {
      small: mapScreenshotPath(row.contentHash, "small"),
      full: mapScreenshotPath(row.contentHash, "full"),
    },
    addedAt: row.createdAt.toISOString(),
    hiddenAt: row.hiddenAt?.toISOString() ?? null,
  };
}

/**
 * The stored picture of a map revision, ready to serve.
 *
 * The picture is immutable and its address names the content it was drawn
 * from, so it is served with a year of cache and an entity tag.
 */
export async function readMapScreenshot(
  contentHash: string,
  kind: MapScreenshotKind,
): Promise<Response> {
  const object = await env.CONTENT.get(mapScreenshotKey(contentHash, kind));
  if (!object) return new Response("Map picture not found", { status: 404 });

  return new Response(object.body, {
    headers: {
      "Content-Type": MAP_SCREENSHOT_CONTENT_TYPE,
      "Cache-Control": MAP_SCREENSHOT_CACHE_CONTROL,
      ETag: object.httpEtag,
    },
  });
}
