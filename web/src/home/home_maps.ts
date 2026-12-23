import type { MapCatalogEntry, MapRank } from "#/maps/schemas.ts";

const RANK_ORDER: Record<MapRank, number> = { S: 0, A: 1, B: 2, C: 3 };

/** The size a quick match is best played on: about 20 by 20. */
const QUICK_MATCH_AREA = 20 * 20;

/** Ranked maps, strongest rank first, keeping the catalog's order inside a rank. */
export function byRank(maps: readonly MapCatalogEntry[]): MapCatalogEntry[] {
  return maps
    .filter((map) => map.rank !== null)
    .map((map, index) => ({ map, index }))
    .sort(
      (left, right) =>
        RANK_ORDER[left.map.rank!] - RANK_ORDER[right.map.rank!] || left.index - right.index,
    )
    .map(({ map }) => map);
}

/**
 * The maps a match against one CPU can be played on, the one offered first
 * leading: of the strongest rank, the one nearest 20 by 20. A map for more
 * armies or with no rank is never offered.
 */
export function duelMaps(maps: readonly MapCatalogEntry[]): MapCatalogEntry[] {
  const duels = byRank(maps).filter((map) => map.playerCount === 2);
  const strayed = (map: MapCatalogEntry) => Math.abs(map.width * map.height - QUICK_MATCH_AREA);
  const [first] = duels
    .filter((map) => map.rank === duels[0]?.rank)
    .sort((left, right) => strayed(left) - strayed(right));
  return first ? [first, ...duels.filter((map) => map !== first)] : [];
}
