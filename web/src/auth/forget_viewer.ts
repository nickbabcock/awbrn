import type { QueryClient } from "@tanstack/react-query";
import { isMapPageKey, mapKeys } from "#/maps/maps.keys.ts";
import { matchKeys } from "#/matches/matches.keys.ts";
import { rankedKeys } from "#/matchmaking/matchmaking.keys.ts";
import { moderationKeys } from "#/moderation/moderation.keys.ts";
import { playerKeys, pushKeys } from "#/players/players.keys.ts";

/**
 * Drop the reads whose answer turns on who asked, when the viewer signs in
 * or out. A new read of that kind belongs in this list.
 *
 * Staff read more than anyone: a private match, a closed lobby's real name, a
 * hidden map, the console. Marking these stale is not enough, since a page
 * draws what is cached while it asks again, and on a shared browser the next
 * person would see it. So they are removed, and read afresh.
 */
export function forgetViewerQueries(queryClient: QueryClient): void {
  for (const queryKey of [
    matchKeys.mine(),
    matchKeys.awaiting(),
    matchKeys.completed(),
    matchKeys.details(),
    rankedKeys.all,
    playerKeys.all,
    pushKeys.subscription(),
    mapKeys.quotas(),
    moderationKeys.all,
  ]) {
    queryClient.removeQueries({ queryKey });
  }
  queryClient.removeQueries({ predicate: (query) => isMapPageKey(query.queryKey) });
}
