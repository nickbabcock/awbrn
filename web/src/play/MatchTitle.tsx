import { useQuery } from "@tanstack/react-query";
import { mapCatalogEntryQueryOptions } from "#/maps/maps.queries.ts";
import type { MyMatchSummary } from "#/matches/schemas.ts";

/**
 * A ranked match is titled by its map; any other by the name its host gave it.
 * The ranked pools name the map; the catalog names it when they do not.
 */
export function MatchTitle({
  isRanked,
  isRankedSaid = false,
  mapName = null,
  match,
}: {
  isRanked: boolean;
  /** Something beside it already says the match is ranked. */
  isRankedSaid?: boolean;
  mapName?: string | null;
  match: Pick<MyMatchSummary, "mapId" | "mapRevision" | "name">;
}) {
  const { data: map } = useQuery({
    ...mapCatalogEntryQueryOptions(match.mapId, match.mapRevision),
    enabled: isRanked && mapName === null,
  });
  if (!isRanked) return <>{match.name}</>;
  const name = mapName ?? map?.name ?? match.name;
  return <>{isRankedSaid ? name : `Ranked, ${name}`}</>;
}
