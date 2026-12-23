import { z } from "zod";
import { awbrnMapDocumentSchema } from "./map_document.ts";
import { MAP_SEARCH_MAX_LENGTH } from "./map_catalog.ts";
import { MAP_ID_LENGTH } from "./map_id.ts";
import { moderationReasonSchema } from "#/moderation/schemas.ts";
import { UserFacingError } from "#/user_facing_error.ts";
import { pageCursorSchema } from "#/utils/cursor.ts";
import { humanTextSchema } from "#/utils/human_text.ts";

/** External systems that can provide maps. */
export const MAP_SOURCE_KINDS = ["awbw"] as const;

export const mapSourceKindSchema = z.enum(MAP_SOURCE_KINDS);

export type MapSourceKind = z.infer<typeof mapSourceKindSchema>;

export const mapIdSchema = z
  .string()
  .length(MAP_ID_LENGTH)
  .regex(/^[0-9a-z]+$/);

export const mapRevisionSchema = z
  .number()
  .int()
  .positive()
  .max(2 ** 31 - 1);

/** Stable map identity plus revision. */
export const mapRefSchema = z.object({
  mapId: mapIdSchema,
  revision: mapRevisionSchema,
});

export type MapRef = z.infer<typeof mapRefSchema>;

/**
 * How good a map revision is, from C at the bottom to S at the top.
 *
 * The order of this list is the order of the ranks. A new revision has no
 * rank: content that changed must earn its rank again.
 */
export const MAP_RANKS = ["C", "B", "A", "S"] as const;

export const mapRankSchema = z.enum(MAP_RANKS);

export type MapRank = z.infer<typeof mapRankSchema>;

/**
 * How a map plays. A map carries as many tags as fit it, or none.
 *
 * Tags belong to the map and not to one of its revisions, because a revision
 * changes the terrain of a map and not the kind of game it makes.
 */
export const MAP_TAGS = ["standard", "fog", "team", "ffa", "high-funds"] as const;

export const mapTagSchema = z.enum(MAP_TAGS);

export type MapTag = z.infer<typeof mapTagSchema>;

/** What each tag is called on screen. */
export const MAP_TAG_LABELS: Record<MapTag, string> = {
  standard: "Standard",
  fog: "Fog",
  team: "Team",
  ffa: "FFA",
  "high-funds": "High funds",
};

/**
 * The player counts the board filters by.
 *
 * Four buttons cover every map AWBW holds: the three sizes a match is usually
 * played at, and one that takes everything above them. The vocabulary is
 * fixed rather than read off the catalog, so the filter row is the same width
 * on an empty catalog as on a full one.
 */
export const MAP_PLAYER_COUNT_FILTERS = ["2", "3", "4", "5+"] as const;

export const mapPlayerCountFilterSchema = z.enum(MAP_PLAYER_COUNT_FILTERS);

export type MapPlayerCountFilter = z.infer<typeof mapPlayerCountFilterSchema>;

/** The lowest player count `5+` takes. */
export const MAP_LARGE_PLAYER_COUNT = 5;

/** What a rank filter button is called when it stands for no rank at all. */
export const MAP_UNRANKED_FILTER = "unranked";

/** A rank the board filters by, or the maps that hold no rank. */
export const mapRankFilterSchema = z.union([mapRankSchema, z.literal(MAP_UNRANKED_FILTER)]);

export type MapRankFilter = z.infer<typeof mapRankFilterSchema>;

/**
 * What the board is narrowed to, beyond its search text.
 *
 * Every list is read as "any of these", except tags, which are read as "all
 * of these": adding a tag narrows the board the way adding a player count
 * widens it, which is what each control looks like it does.
 */
export const mapCatalogFilterSchema = z.object({
  playerCounts: z.array(mapPlayerCountFilterSchema).max(MAP_PLAYER_COUNT_FILTERS.length).optional(),
  ranks: z
    .array(mapRankFilterSchema)
    .max(MAP_RANKS.length + 1)
    .optional(),
  tags: z.array(mapTagSchema).max(MAP_TAGS.length).optional(),
});

export type MapCatalogFilter = z.infer<typeof mapCatalogFilterSchema>;

/** What each player-count button is called on screen. */
export const MAP_PLAYER_COUNT_FILTER_LABELS: Record<MapPlayerCountFilter, string> = {
  "2": "2P",
  "3": "3P",
  "4": "4P",
  "5+": "5P+",
};

/** What each rank button is called on screen. */
export const MAP_RANK_FILTER_LABELS: Record<MapRankFilter, string> = {
  S: "S",
  A: "A",
  B: "B",
  C: "C",
  [MAP_UNRANKED_FILTER]: "Unranked",
};

/** Give a map revision a rank, or take the rank it holds away. */
export const mapRankUpdateSchema = z.object({
  map: mapRefSchema,
  rank: mapRankSchema.nullable(),
  /** Ranking is always a moderator act, so the record always has a reason. */
  reason: moderationReasonSchema,
});

export type MapRankUpdate = z.infer<typeof mapRankUpdateSchema>;

/** Take a map out of the catalog, or put it back. */
export const mapVisibilityUpdateSchema = z.object({
  mapId: mapIdSchema,
  hidden: z.boolean(),
  /** Always a moderator act, so the record always has a reason. */
  reason: moderationReasonSchema,
});

export type MapVisibilityUpdate = z.infer<typeof mapVisibilityUpdateSchema>;

/** Replace every tag on a map with the tags named here. */
export const mapTagsUpdateSchema = z.object({
  mapId: mapIdSchema,
  tags: z.array(mapTagSchema).max(MAP_TAGS.length),
  /** Required of a moderator tagging a map they did not write. */
  reason: moderationReasonSchema.optional(),
});

export type MapTagsUpdate = z.infer<typeof mapTagsUpdateSchema>;

/** What the catalog is asked for: a page of it, and what to look for. */
export const mapCatalogRequestSchema = mapCatalogFilterSchema.extend({
  cursor: pageCursorSchema.optional(),
  search: z.string().max(MAP_SEARCH_MAX_LENGTH).optional(),
});

export type MapCatalogRequest = z.infer<typeof mapCatalogRequestSchema>;

/**
 * How large a board the editor will open.
 *
 * The floor is the smallest board that can seat two armies and still have
 * ground between them; the ceiling is the largest board
 * `awbrnMapDocumentSchema` takes. Both are stated here so the editor and the
 * server refuse the same sizes.
 */
export const MAP_EDITOR_MIN_SIZE = 5;
export const MAP_EDITOR_MAX_SIZE = 64;

/** The board a new map starts on: the size most AWBW maps are drawn at. */
export const MAP_EDITOR_DEFAULT_SIZE = { width: 20, height: 16 } as const;

export const mapEditorSizeSchema = z
  .number()
  .int()
  .min(MAP_EDITOR_MIN_SIZE)
  .max(MAP_EDITOR_MAX_SIZE);

export const MAP_NAME_MAX = 80;

/** A longer author line is cut to fit. */
export const MAP_AUTHOR_MAX = 80;

/**
 * A map the editor asks AWBRN to keep.
 *
 * A request with no `mapId` writes a new map. An edit also names the revision
 * and map name it opened, so the server can refuse stale work.
 */
const mapSaveContentSchema = z.object({
  name: humanTextSchema({ max: MAP_NAME_MAX }),
  // The document schema holds every map the site reads, an imported one
  // included, so the board a map maker draws is held to the editor's own
  // smallest size here rather than there.
  document: awbrnMapDocumentSchema.refine(
    (document) => document.width >= MAP_EDITOR_MIN_SIZE && document.height >= MAP_EDITOR_MIN_SIZE,
    { message: `a board is at least ${MAP_EDITOR_MIN_SIZE} tiles on a side` },
  ),
});

export const mapSaveRequestSchema = z.union([
  mapSaveContentSchema.extend({
    mapId: mapIdSchema,
    expectedRevision: mapRevisionSchema,
    // Compared with the stored name as it is, so it is not normalized.
    expectedName: z.string().max(MAP_NAME_MAX),
  }),
  mapSaveContentSchema.extend({
    mapId: z.undefined().optional(),
    expectedRevision: z.undefined().optional(),
  }),
]);

export type MapSaveRequest = z.infer<typeof mapSaveRequestSchema>;

/** Where a saved map now lives, and what number it is on. */
export interface MapSaveResult {
  mapId: string;
  revision: number;
  /** False when the map already held the board as a revision. */
  written: boolean;
}

/**
 * The messages `saveMapFn` refuses a revision with, so the editor can tell
 * which recovery applies. Each leaves saving it as a new map.
 */
export const MAP_SAVE_REFUSALS = {
  changed: "This map changed after you opened it.",
  missing: "Map not found",
  forbidden: "This map is no longer yours to revise.",
  /** Prefixes the reason the document checks give. */
  board: "Board not accepted: ",
  /** Prefixes which of the account's map quotas the save would pass. */
  limit: "Map limit reached: ",
} as const;

/**
 * A save request as `saveMapFn` reads it.
 *
 * What the schema turns down is the board or the name the player gave, so
 * its reasons go back to the editor as a refusal, the way the engine's do.
 */
export function parseMapSaveRequest(input: z.input<typeof mapSaveRequestSchema>): MapSaveRequest {
  const parsed = mapSaveRequestSchema.safeParse(input);
  if (parsed.success) return parsed.data;
  const reasons = parsed.error.issues.map((issue) => issue.message).join("; ");
  throw new UserFacingError(MAP_SAVE_REFUSALS.board + reasons);
}

/** An AWBW map a player asks AWBRN to hold. */
export const awbwMapImportRequestSchema = z.object({
  sourceMapId: z
    .number()
    .int()
    .positive()
    .max(2 ** 31 - 1),
});

export type AwbwMapImportRequest = z.infer<typeof awbwMapImportRequestSchema>;

/** Where a map in the catalog came from. */
export interface MapOrigin {
  kind: MapSourceKind;
  sourceMapId: number;
}

/** One map, as the catalog lists it. */
export interface MapCatalogEntry {
  mapId: string;
  revision: number;
  name: string;
  author: string;
  /**
   * Who on this site wrote the map, or null when nobody here did.
   *
   * The catalog is the same for every viewer and is cached that way, so the
   * entry carries the fact and a screen runs `mapTagGrant` against it. What
   * the viewer may do is never baked into a shared list.
   */
  authorUserId: string | null;
  playerCount: number;
  /** The rank of this revision, or null while it is unranked. */
  rank: MapRank | null;
  /** The tags of the map, in vocabulary order. */
  tags: MapTag[];
  width: number;
  height: number;
  origin: MapOrigin | null;
  /** Addresses of the two pictures of this revision. */
  screenshot: { small: string; full: string };
  addedAt: string;
  /**
   * When a moderator took the map out of the catalog, or null while it is
   * listed. Only a revision a match already names, or a moderator, reads an
   * entry that carries one: the board and a map's own page leave it out.
   */
  hiddenAt: string | null;
}

export interface MapCatalogResponse {
  maps: MapCatalogEntry[];
  pageSize: number;
  hasNextPage: boolean;
  nextCursor: string | null;
}
