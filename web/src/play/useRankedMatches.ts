import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo } from "react";
import { invalidateMatchLists } from "#/matches/matches.keys.ts";
import { rankedKeys } from "#/matchmaking/matchmaking.keys.ts";
import { rankedOverviewQueryOptions } from "#/matchmaking/matchmaking.queries.ts";
import { rankedMatchFacts, type RankedMatchFacts } from "#/play/match_rows.ts";

/** The ranked overview's facts, read again when a pairing's window runs out. */
export function useRankedMatches(): RankedMatchFacts {
  const { data: ranked } = useQuery(rankedOverviewQueryOptions());
  const facts = useMemo(() => rankedMatchFacts(ranked), [ranked]);

  // A pairing whose window runs out owes nothing, so both are read again then.
  const queryClient = useQueryClient();
  const windowEnd = Math.min(...facts.confirmDeadlines.values());
  useEffect(() => {
    if (!Number.isFinite(windowEnd)) return;
    const timer = setTimeout(
      () => {
        void queryClient.invalidateQueries({ queryKey: rankedKeys.overview() });
        void invalidateMatchLists(queryClient);
      },
      Math.max(0, windowEnd - Date.now()),
    );
    return () => clearTimeout(timer);
  }, [queryClient, windowEnd]);
  return facts;
}
