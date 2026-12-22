import type { QueryClient } from "@tanstack/react-query";

export function normalizeJoinSlug(joinSlug: string | null | undefined): string | null {
  return joinSlug && joinSlug.length > 0 ? joinSlug : null;
}

export const matchKeys = {
  all: ["matches"] as const,
  browse: () => [...matchKeys.all, "browse"] as const,
  mine: () => [...matchKeys.all, "mine"] as const,
  awaiting: () => [...matchKeys.all, "awaiting"] as const,
  completed: () => [...matchKeys.all, "completed"] as const,
  details: () => [...matchKeys.all, "detail"] as const,
  detail: (matchId: string, joinSlug: string | null | undefined) =>
    [...matchKeys.details(), matchId, normalizeJoinSlug(joinSlug)] as const,
};

/** Read the lists of matches again, after a match was made or its lobby changed. */
export function invalidateMatchLists(queryClient: QueryClient): Promise<unknown> {
  return Promise.all(
    [matchKeys.browse(), matchKeys.mine(), matchKeys.awaiting()].map((queryKey) =>
      queryClient.invalidateQueries({ queryKey }),
    ),
  );
}
