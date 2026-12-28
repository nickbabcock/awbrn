import { useInfiniteQuery } from "@tanstack/react-query";
import { useMemo } from "react";
import { duelMaps } from "#/home/home_maps.ts";
import { mapCatalogQueryOptions } from "#/maps/maps.queries.ts";
import { MAP_RANKS, type MapCatalogEntry } from "#/maps/schemas.ts";

/** The ranked maps, strongest rank first. */
export function rankedMapsQueryOptions() {
  return mapCatalogQueryOptions(null, { ranks: [...MAP_RANKS] });
}

/** The ranked duel maps, the one a quick match is offered on first. */
export function useDuelMaps(): MapCatalogEntry[] {
  const { data } = useInfiniteQuery(rankedMapsQueryOptions());
  return useMemo(() => duelMaps(data?.pages.flatMap((page) => page.maps) ?? []), [data]);
}
