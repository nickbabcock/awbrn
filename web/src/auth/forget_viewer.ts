import type { QueryClient, QueryFilters } from "@tanstack/react-query";
import { isMapPageKey } from "#/maps/maps.keys.ts";
import { matchKeys } from "#/matches/matches.keys.ts";
import { rankedKeys } from "#/matchmaking/matchmaking.keys.ts";
import { moderationKeys } from "#/moderation/moderation.keys.ts";
import { playerKeys } from "#/players/players.keys.ts";

/**
 * Drop the reads whose answer turns on who asked, when the viewer signs in
 * or out.
 *
 * Staff read more than anyone: a private match, a closed lobby's real name, a
 * hidden map, the console. Marking these stale is not enough, since a page
 * draws what is cached while it asks again, and on a shared browser the next
 * person would see what staff saw. So they are removed, and read afresh.
 *
 * `type` narrows it to the reads no page is drawing.
 */
export function forgetViewerQueries(queryClient: QueryClient, type?: QueryFilters["type"]): void {
  queryClient.removeQueries({ queryKey: matchKeys.details(), type });
  queryClient.removeQueries({ queryKey: moderationKeys.all, type });
  queryClient.removeQueries({ predicate: (query) => isMapPageKey(query.queryKey), type });
}

/** Drop everything read for the player who was signed in. */
export function forgetPlayerQueries(queryClient: QueryClient, type?: QueryFilters["type"]): void {
  queryClient.removeQueries({ queryKey: matchKeys.mine(), type });
  queryClient.removeQueries({ queryKey: matchKeys.awaiting(), type });
  queryClient.removeQueries({ queryKey: rankedKeys.all, type });
  queryClient.removeQueries({ queryKey: matchKeys.completed(), type });
  queryClient.removeQueries({ queryKey: playerKeys.all, type });
  queryClient.removeQueries({ queryKey: ["push", "subscription"], type });
  forgetViewerQueries(queryClient, type);
}
