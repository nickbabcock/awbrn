import { createFileRoute, redirect } from "@tanstack/react-router";
import { useSuspenseQuery } from "@tanstack/react-query";
import { sessionQueryOptions } from "#/auth/auth.queries.ts";
import { SectionNotFound } from "#/components/NotFound.tsx";
import { mapCatalogEntryQueryOptions, mapRevisionQueryOptions } from "#/maps/maps.queries.ts";
import { MATCH_NOT_FOUND, matchIdSchema } from "#/matches/match_id.ts";
import { matchDetailQueryOptions, myMatchesQueryOptions } from "#/matches/matches.queries.ts";
import { MatchActivePage } from "#/matches/screens/MatchActivePage.tsx";
import { MatchLobbyPage } from "#/matches/screens/MatchLobbyPage.tsx";
import { MatchReplayPage } from "#/matches/screens/MatchReplayPage.tsx";
import { RankedPendingPage } from "#/matchmaking/screens/RankedPendingPage.tsx";
import { notFoundOn, requireParam } from "#/not_found.ts";
import { pageHead } from "#/site_head.ts";

type MatchSearch = {
  join?: string;
};

export const Route = createFileRoute("/matches/$matchId")({
  validateSearch: (search: Record<string, unknown>): MatchSearch => ({
    join: typeof search.join === "string" && search.join.length > 0 ? search.join : undefined,
  }),
  loaderDeps: ({ search }) => ({
    joinSlug: search.join ?? null,
  }),
  loader: async ({ context, deps, params }) => {
    requireParam(matchIdSchema, params.matchId);
    // A private match is "not found" to a viewer without its invite, the same
    // as one that never existed, so the two answer alike.
    const match = await context.queryClient
      .ensureQueryData(matchDetailQueryOptions(params.matchId, deps.joinSlug))
      .catch(notFoundOn(MATCH_NOT_FOUND));

    // Only the host is told a private lobby's invite. Kept in their address
    // too, so the link they copy from the browser lets a friend in.
    if (match.phase === "lobby" && match.joinSlug && deps.joinSlug !== match.joinSlug) {
      throw redirect({
        params,
        replace: true,
        search: { join: match.joinSlug },
        to: "/matches/$matchId",
      });
    }

    // A briefing is about its map, so the map arrives with the first paint
    // rather than replacing an identifier a moment later. A map that cannot be
    // read is not a reason to fail the page: the screen has its own fallback.
    if (match.phase === "lobby" || match.phase === "pending") {
      const session = await context.queryClient.ensureQueryData(sessionQueryOptions());
      // A seat with no commander opens on the player's last one, which is read
      // from their matches, so the face is there on the first paint.
      const needsOpeningCo = match.participants.some(
        (seat) => seat.userId === session?.user.id && seat.coId === null && !seat.ready,
      );
      await Promise.all([
        needsOpeningCo
          ? context.queryClient.ensureQueryData(myMatchesQueryOptions()).catch(() => undefined)
          : null,
        context.queryClient
          .ensureQueryData(mapCatalogEntryQueryOptions(match.mapId, match.mapRevision))
          .catch(() => undefined),
        // Only a lobby reads the terrain: its armies, and its Labs.
        match.phase === "lobby"
          ? context.queryClient
              .ensureQueryData(mapRevisionQueryOptions(match.mapId, match.mapRevision))
              .catch(() => undefined)
          : null,
      ]);
    }
  },
  // Only "Match": the players and the map are for those who may read it.
  head: () => pageHead("Match"),
  notFoundComponent: () => (
    <SectionNotFound
      description="A private match opens only from its invite. Ask the host for the link."
      title="Match not found"
    />
  ),
  component: MatchRouteComponent,
});

function MatchRouteComponent() {
  const { matchId } = Route.useParams();
  const search = Route.useSearch();
  const joinSlug = search.join ?? null;
  const { data: match } = useSuspenseQuery(matchDetailQueryOptions(matchId, joinSlug));

  // Keyed by the match below: a page left for another match's keeps nothing of
  // it, and what its connection is still sent goes nowhere.
  if (match.phase === "pending") {
    // A ranked pairing is the only match that reaches this phase. It has no
    // host, no seats to claim, and no invite, so it does not use the lobby.
    return <RankedPendingPage joinSlug={joinSlug} key={matchId} matchId={matchId} />;
  }

  if (match.phase === "active") {
    // The slug travels with the viewer: a private match stays unreadable to a
    // non-participant without it, and the invite link is the only way in.
    return <MatchActivePage joinSlug={joinSlug} key={matchId} matchId={matchId} />;
  }

  if (match.phase === "completed") {
    // A match keeps its address after it ends. What was a board to play on
    // becomes a board to read, which is the same match at the same link.
    return <MatchReplayPage joinSlug={joinSlug} key={matchId} matchId={matchId} />;
  }
  return <MatchLobbyPage joinSlug={joinSlug} key={matchId} matchId={matchId} />;
}
