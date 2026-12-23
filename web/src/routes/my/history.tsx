import { createFileRoute } from "@tanstack/react-router";
import { requireSignIn } from "#/auth/sign_in_redirect.ts";
import { myCompletedMatchesQueryOptions } from "#/matches/matches.queries.ts";
import { MatchHistoryPage } from "#/matches/screens/MatchHistoryPage.tsx";
import { pageHead } from "#/site_head.ts";

export const Route = createFileRoute("/my/history")({
  beforeLoad: ({ context, location }) => requireSignIn(context.queryClient, location.href),
  loader: async ({ context }) => {
    await context.queryClient.ensureInfiniteQueryData(myCompletedMatchesQueryOptions());
  },
  head: () => pageHead("History"),
  component: MatchHistoryRoute,
});

function MatchHistoryRoute() {
  return <MatchHistoryPage />;
}
