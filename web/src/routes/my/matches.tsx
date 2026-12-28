import { createFileRoute } from "@tanstack/react-router";
import { requireSignIn } from "#/auth/sign_in_redirect.ts";
import { myMatchesQueryOptions } from "#/matches/matches.queries.ts";
import { MyMatchesPage } from "#/matches/screens/MyMatchesPage.tsx";
import { rankedOverviewQueryOptions } from "#/matchmaking/matchmaking.queries.ts";
import { prefetchMatchRows } from "#/play/prefetch_rows.ts";
import { pageHead } from "#/site_head.ts";

export const Route = createFileRoute("/my/matches")({
  beforeLoad: ({ context, location }) => requireSignIn(context.queryClient, location.href),
  loader: async ({ context }) => {
    const [mine, ranked] = await Promise.all([
      context.queryClient.ensureQueryData(myMatchesQueryOptions()),
      // Ranked matches are titled by their map, which the overview says.
      context.queryClient.ensureQueryData(rankedOverviewQueryOptions()).catch(() => undefined),
    ]);
    // The rows the screen opens on arrive whole: each map's minimap and each
    // table's opponents, not paper wells filling in.
    await prefetchMatchRows(context.queryClient, mine.matches, ranked);
  },
  head: () => pageHead("My games"),
  component: MyMatchesRoute,
});

function MyMatchesRoute() {
  return <MyMatchesPage />;
}
