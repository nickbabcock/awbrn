import { normalizeMapSearch } from "./map_catalog.ts";
import { normalizeMapCatalogFilters } from "./map_taxonomy.ts";
import type { MapCatalogFilter } from "./schemas.ts";

export const mapKeys = {
  all: ["maps"] as const,
  catalog: (search?: string | null, filters?: MapCatalogFilter | null) =>
    [
      ...mapKeys.all,
      "catalog",
      normalizeMapSearch(search),
      normalizeMapCatalogFilters(filters),
    ] as const,
  map: (mapId: string) => [...mapKeys.all, mapId, "current"] as const,
  entry: (mapId: string, revision: number) => [...mapKeys.all, mapId, revision, "entry"] as const,
  revision: (mapId: string, revision: number) => [...mapKeys.all, mapId, revision] as const,
  quotas: () => [...mapKeys.all, "quota"] as const,
  quota: (isNewMap: boolean) => [...mapKeys.quotas(), isNewMap] as const,
};

/**
 * Whether a query key is a map's own page. Its answer turns on who asks: a
 * moderator reads a hidden map and anybody else reads nothing. So these are
 * dropped when the viewer signs in or out.
 */
export function isMapPageKey(queryKey: readonly unknown[]): boolean {
  return queryKey.length === 3 && queryKey[0] === mapKeys.all[0] && queryKey[2] === "current";
}
