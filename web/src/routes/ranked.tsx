import { createFileRoute } from "@tanstack/react-router";
import { requireSignIn } from "#/auth/sign_in_redirect.ts";
import { RankedHubPage } from "#/matchmaking/screens/RankedHubPage.tsx";
import {
  rankedOverviewQueryOptions,
  rankedStandingsQueryOptions,
} from "#/matchmaking/matchmaking.queries.ts";
import { rankedMapsQueryOptions } from "#/home/ranked_maps.ts";
import { myMatchesQueryOptions } from "#/matches/matches.queries.ts";
import { prefetchMatchRows } from "#/play/prefetch_rows.ts";
import { rankedPoolSchema, type RankedPool } from "#/matches/schemas.ts";
import { pageHead } from "#/site_head.ts";

/** The pool the hub opens on, and the one the address leaves out. */
const DEFAULT_RANKED_POOL: RankedPool = "async";

type RankedSearch = {
  /** Absent for the default pool, which keeps the plain address clean. */
  pool?: RankedPool;
};

export const Route = createFileRoute("/ranked")({
  // The pool lives in the address, so a player can keep one open in a tab. An
  // address which names no pool, or a pool which does not exist, opens the
  // default rather than failing.
  validateSearch: (search: Record<string, unknown>): RankedSearch => {
    const chosen = rankedPoolSchema.safeParse(search.pool);
    return chosen.success && chosen.data !== DEFAULT_RANKED_POOL ? { pool: chosen.data } : {};
  },
  beforeLoad: ({ context, location }) => requireSignIn(context.queryClient, location.href),
  loaderDeps: ({ search }) => ({ pool: search.pool ?? DEFAULT_RANKED_POOL }),
  loader: async ({ context, deps }) => {
    // The standings are part of the first view, so they render with it rather
    // than arriving after it and pushing the panel down.
    const [overview, mine] = await Promise.all([
      context.queryClient.ensureQueryData(rankedOverviewQueryOptions()),
      context.queryClient.ensureQueryData(myMatchesQueryOptions()),
      context.queryClient.ensureQueryData(rankedStandingsQueryOptions(deps.pool)),
      context.queryClient.ensureInfiniteQueryData(rankedMapsQueryOptions()).catch(() => undefined),
    ]);
    // The pool's games lead the page, so their pictures arrive with it.
    const slots = overview.pools.find((entry) => entry.pool === deps.pool);
    const ids = new Set(
      [...(slots?.pending ?? []), ...(slots?.inPlay ?? [])].map((slot) => slot.matchId),
    );
    await prefetchMatchRows(
      context.queryClient,
      mine.matches.filter((match) => ids.has(match.matchId)),
      overview,
    );
  },
  head: () => pageHead("Ranked"),
  component: RankedRoute,
});

function RankedRoute() {
  const { pool = DEFAULT_RANKED_POOL } = Route.useSearch();
  const navigate = Route.useNavigate();

  return (
    <RankedHubPage
      onSelectPool={(next) =>
        void navigate({ search: next === DEFAULT_RANKED_POOL ? {} : { pool: next } })
      }
      pool={pool}
    />
  );
}
