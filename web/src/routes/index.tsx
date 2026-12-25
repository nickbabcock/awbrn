import { createFileRoute } from "@tanstack/react-router";
import { sessionQueryOptions } from "#/auth/auth.queries.ts";
import { duelMaps } from "#/home/home_maps.ts";
import { HomePage } from "#/home/HomePage.tsx";
import { rankedMapsQueryOptions } from "#/home/ranked_maps.ts";
import { mapRevisionQueryOptions } from "#/maps/maps.queries.ts";
import { matchesBrowseQueryOptions, myMatchesQueryOptions } from "#/matches/matches.queries.ts";
import { rankedOverviewQueryOptions } from "#/matchmaking/matchmaking.queries.ts";
import { HOME_LOBBY_COUNT, prefetchLobbyRows, prefetchMatchRows } from "#/play/prefetch_rows.ts";

export const Route = createFileRoute("/")({
  // The queue is the first thing the screen draws, so it arrives with the
  // page rather than pushing the briefing down a moment later.
  loader: async ({ context }) => {
    const { queryClient } = context;
    const session = await queryClient.ensureQueryData(sessionQueryOptions());
    const [browse, mine, maps, ranked] = await Promise.all([
      session ? queryClient.ensureInfiniteQueryData(matchesBrowseQueryOptions()) : null,
      session ? queryClient.ensureQueryData(myMatchesQueryOptions()) : null,
      // The catalog only decorates home, so a failed read leaves it bare
      // rather than failing the page.
      queryClient.ensureInfiniteQueryData(rankedMapsQueryOptions()).catch(() => undefined),
      // Ranked matches are titled by their map and a pairing's window comes
      // from the ranked overview, so it arrives with the queue it labels.
      session
        ? queryClient.ensureQueryData(rankedOverviewQueryOptions()).catch(() => undefined)
        : undefined,
    ]);
    // The map a match against the CPU is offered on: its seats give the armies.
    const [duel] = duelMaps(maps?.pages.flatMap((page) => page.maps) ?? []);
    // What waits on the player leads the screen, so its rows arrive whole.
    // Open lobbies follow it (the rail, or the first match's rows).
    const lobbies = (browse?.pages[0]?.matches ?? []).filter(
      (lobby) => !mine?.matches.some((match) => match.matchId === lobby.matchId),
    );
    await Promise.all([
      mine !== null && duel
        ? queryClient
            .ensureQueryData(mapRevisionQueryOptions(duel.mapId, duel.revision))
            .catch(() => undefined)
        : null,
      mine !== null ? prefetchMatchRows(queryClient, mine.matches, ranked) : null,
      prefetchLobbyRows(queryClient, lobbies.slice(0, HOME_LOBBY_COUNT), session?.user.id ?? null),
    ]);
  },
  component: HomePage,
});
