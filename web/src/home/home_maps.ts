import type { MapCatalogEntry } from "#/maps/schemas.ts";

/** The size a quick match is best played on: about 20 by 20. */
const QUICK_MATCH_AREA = 20 * 20;

/**
 * The ranked duel maps a CPU match can be played on, the one offered first leading: of the
 * strongest rank, the one nearest 20 by 20. `maps` are ranked and strongest first, as
 * `rankedMapsQueryOptions` reads them.
 */
export function duelMaps(maps: readonly MapCatalogEntry[]): MapCatalogEntry[] {
  const duels = maps.filter((map) => map.playerCount === 2);
  const strayed = (map: MapCatalogEntry) => Math.abs(map.width * map.height - QUICK_MATCH_AREA);
  const [first] = duels
    .filter((map) => map.rank === duels[0]?.rank)
    .sort((left, right) => strayed(left) - strayed(right));
  return first ? [first, ...duels.filter((map) => map !== first)] : [];
}
