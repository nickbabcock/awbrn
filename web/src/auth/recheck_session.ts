import type { QueryClient } from "@tanstack/react-query";
import { recheckSessionFn } from "./auth.functions.ts";
import { sessionQueryOptions } from "./auth.queries.ts";
import { forgetPlayerQueries } from "./forget_viewer.ts";

/**
 * Whether anybody is signed in now, for a page told its session has ended.
 * Somebody is after signing in again in another tab. If nobody is, the
 * player's cached reads go, but what is on screen stays until they leave it.
 */
export async function recheckSession(
  queryClient: QueryClient,
  recheck: typeof recheckSessionFn = recheckSessionFn,
): Promise<boolean> {
  const session = await queryClient.fetchQuery({
    ...sessionQueryOptions(),
    queryFn: () => recheck(),
    retry: 3,
    staleTime: 0,
  });
  if (session !== null) return true;
  forgetPlayerQueries(queryClient, "inactive");
  return false;
}
