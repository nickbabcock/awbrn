import { createServerFn } from "@tanstack/react-start";
import { actorMiddleware, requirePermission } from "#/auth/permission.middleware.ts";
import { z } from "zod";
import {
  awbwMapImportRequestSchema,
  mapCatalogRequestSchema,
  mapIdSchema,
  mapRankUpdateSchema,
  mapRefSchema,
  mapSaveRequestSchema,
  mapTagsUpdateSchema,
} from "./schemas.ts";
import {
  findCatalogEntry,
  findCurrentCatalogEntry,
  importAwbwMapToCatalog,
  listCatalogMaps,
  loadMapRevision,
  mapQuotaNotice,
  mapSlotFactionIds,
  saveEditedMap,
  setMapRevisionRank,
  setMapTags,
} from "./maps.server.ts";
import { rateLimitBindings, requireFnRateLimit } from "#/rate_limit.ts";

/**
 * One map revision, with the faction each of its seats starts with.
 *
 * The seat factions travel with the document because only the server can read
 * them: the rule lives in the map crate, behind the same wasm the engine runs
 * on. A screen that shows a seat's crest reads them rather than deciding.
 */
export const getMapRevisionFn = createServerFn({ method: "GET" })
  .validator(mapRefSchema)
  .handler(async ({ data }) => {
    const document = await loadMapRevision(data);
    return {
      ...document,
      slotFactionIds: mapSlotFactionIds(document),
    };
  });

/**
 * One catalog entry, which is where a screen gets a map's pictures.
 *
 * A match names a map revision and nothing else, so a screen that wants to
 * show the board asks for the entry rather than drawing the document.
 */
export const getMapCatalogEntryFn = createServerFn({ method: "GET" })
  .validator(mapRefSchema)
  .handler(async ({ data }) => findCatalogEntry(data));

/**
 * One map at the revision the board is listing, which is what a map's own
 * page is drawn from.
 *
 * Nothing about the viewer is read here, so the answer is the same for
 * everybody and caches that way. What a viewer may do to the map is decided
 * on the screen by `mapTagGrant` and `mapRankGrant`, from the author this
 * entry already carries.
 */
export const getMapFn = createServerFn({ method: "GET" })
  .validator(z.object({ mapId: mapIdSchema }))
  .handler(async ({ data }) => findCurrentCatalogEntry(data.mapId));

export const listMapsFn = createServerFn({ method: "GET" })
  .validator(mapCatalogRequestSchema)
  .handler(async ({ data }) => listCatalogMaps(data));

/**
 * Put an AWBW map in the catalog.
 *
 * Importing is held behind a permission because it spends a fetch to AWBW and
 * a render for every map it adds. Every signed-in player holds it; resolving
 * the actor is also what shuts a banned account out.
 */
export const importAwbwMapFn = createServerFn({ method: "POST" })
  .middleware([requirePermission({ map: ["import"] })])
  .validator(awbwMapImportRequestSchema)
  .handler(async ({ data, context }) => {
    await requireFnRateLimit(
      rateLimitBindings().IMPORT_MAP_RATE_LIMITER,
      `user:${context.actor.userId}`,
    );
    return importAwbwMapToCatalog(data.sourceMapId);
  });

/**
 * Rank a map revision, or take away the rank it holds.
 *
 * The middleware answers the role, which is the cheap half of the question.
 * The other half turns on the map: nobody ranks their own work, so
 * `setMapRevisionRank` loads the author and puts it to `mapRankGrant`.
 */
export const setMapRankFn = createServerFn({ method: "POST" })
  .middleware([requirePermission({ map: ["rank"] })])
  .validator(mapRankUpdateSchema)
  .handler(async ({ data, context }) => {
    await setMapRevisionRank(data.map, data.rank, {
      actor: context.actor,
      reason: data.reason,
    });
    return { rank: data.rank };
  });

/**
 * Replace every tag on a map.
 *
 * The author of a map may tag it and so may a moderator, which is a question
 * the middleware cannot answer because it turns on the map. `setMapTags`
 * loads the map and puts it to `mapTagGrant`.
 */
export const setMapTagsFn = createServerFn({ method: "POST" })
  .middleware([actorMiddleware])
  .validator(mapTagsUpdateSchema)
  .handler(async ({ data, context }) => {
    return {
      tags: await setMapTags({
        mapId: data.mapId,
        tags: data.tags,
        actor: context.actor,
        reason: data.reason,
      }),
    };
  });

/**
 * Keep a map the editor drew.
 *
 * The board arrives as a document and is checked here rather than believed:
 * `saveEditedMap` puts it through the same validation and the same hashing an
 * imported map goes through. Whether it may be written over an existing map is
 * decided there too, from the author the map already names.
 *
 * It shares the import limiter because it spends the same thing an import
 * does: two renders and a write for each map that reaches the catalog.
 */
export const saveMapFn = createServerFn({ method: "POST" })
  .middleware([requirePermission({ map: ["write"] })])
  .validator(mapSaveRequestSchema)
  .handler(async ({ data, context }) => {
    await requireFnRateLimit(
      rateLimitBindings().IMPORT_MAP_RATE_LIMITER,
      `user:${context.actor.userId}`,
    );
    return saveEditedMap(data, context.actor);
  });

/**
 * Why the signed-in player could not keep a board saved now, or null.
 *
 * The editor asks as it opens, so a player at a limit is told before they
 * draw rather than when they save. The save checks again for itself.
 */
export const getMapQuotaNoticeFn = createServerFn({ method: "GET" })
  .middleware([actorMiddleware])
  .validator(z.object({ isNewMap: z.boolean() }))
  .handler(async ({ data, context }) => ({
    notice: await mapQuotaNotice(context.actor.userId, data.isNewMap),
  }));
