/**
 * What a hidden map is called where its matches are still listed.
 *
 * Hiding a map takes it off the catalog, and a map is usually hidden for its
 * name or its author line. The matches already played on it stay readable,
 * so every read that shows a map by a match's revision (lobby rows, a match's
 * board, a profile's history, the ranked overview) names it with these in
 * place of its own words. Its own page, which only staff reach once it is
 * hidden, keeps the real ones.
 */

import { sql, type SQL } from "drizzle-orm";
import { maps } from "#/db/global.ts";

export const HIDDEN_MAP_NAME = "Hidden map";
export const HIDDEN_MAP_AUTHOR = "Hidden";

/** The map's name, or the stand-in while it is hidden. */
export function publicMapName(): SQL<string> {
  return sql<string>`case when ${maps.hiddenAt} is null then ${maps.name} else ${HIDDEN_MAP_NAME} end`;
}

/** The map's author line, or the stand-in while it is hidden. */
export function publicMapAuthor(): SQL<string> {
  return sql<string>`case when ${maps.hiddenAt} is null then ${maps.author} else ${HIDDEN_MAP_AUTHOR} end`;
}
