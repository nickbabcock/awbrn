import type { QueryClient } from "@tanstack/react-query";
import { isMapPageKey } from "#/maps/maps.keys.ts";
import { matchKeys } from "#/matches/matches.keys.ts";
import { moderationKeys } from "#/moderation/moderation.keys.ts";

/**
 * Drop the reads whose answer turns on who asked, when the viewer signs in
 * or out.
 *
 * Staff read more than anyone: a private match, a closed lobby's real name, a
 * hidden map, the console. Marking these stale is not enough, since a page
 * draws what is cached while it asks again, and on a shared browser the next
 * person would see what staff saw. So they are removed, and read afresh.
 */
export function forgetViewerQueries(queryClient: QueryClient): void {
  queryClient.removeQueries({ queryKey: matchKeys.details() });
  queryClient.removeQueries({ queryKey: moderationKeys.all });
  queryClient.removeQueries({ predicate: (query) => isMapPageKey(query.queryKey) });
}
