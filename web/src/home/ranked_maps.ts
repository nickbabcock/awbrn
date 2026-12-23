import { mapCatalogQueryOptions } from "#/maps/maps.queries.ts";
import { MAP_RANKS } from "#/maps/schemas.ts";

/** Home and the landing read this one list. */
export function rankedMapsQueryOptions() {
  return mapCatalogQueryOptions(null, { ranks: [...MAP_RANKS] });
}
