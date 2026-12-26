import type { QueryClient } from "@tanstack/react-query";
import { mapCatalogEntryQueryOptions } from "#/maps/maps.queries.ts";
import { matchDetailQueryOptions } from "#/matches/matches.queries.ts";
import type { MatchBrowseSummary, MyMatchSummary } from "#/matches/schemas.ts";
import type { RankedOverview } from "#/matchmaking/ranked_overview.server.ts";
import { orderMatchRows, rankedMatchFacts } from "#/play/match_rows.ts";

/** How many match rows a screen loads whole before it draws. */
export const ROW_PREFETCH = 8;

/** How many open lobbies stand beside the player's matches on home. */
export const HOME_LOBBY_COUNT = 2;

/**
 * Loads what the leading rows of the viewer's matches draw, in the order the
 * pages list them, so they arrive whole: each map's minimap and each table's
 * opponents. A lobby still filling shows its seats, which the list already
 * carries. A failure leaves the row to fetch on its own.
 */
export async function prefetchMatchRows(
  queryClient: QueryClient,
  matches: readonly MyMatchSummary[],
  ranked: RankedOverview | undefined,
): Promise<void> {
  const rows = orderMatchRows(matches, rankedMatchFacts(ranked)).slice(0, ROW_PREFETCH);
  await Promise.all(
    rows.flatMap(({ match }) => [
      queryClient
        .ensureQueryData(mapCatalogEntryQueryOptions(match.mapId, match.mapRevision))
        .catch(() => undefined),
      match.phase === "lobby" || match.phase === "draft"
        ? null
        : queryClient
            .ensureQueryData(matchDetailQueryOptions(match.matchId, null))
            .catch(() => undefined),
    ]),
  );
}

/**
 * Loads what the leading open-lobby rows draw: each map's minimap, name and
 * size, so the rows arrive whole. The list already carries the seats; only a
 * lobby the viewer sits in reads its match record, for the viewer's own
 * commander, which the lobby seals from everyone else. A failure leaves the
 * row to fetch on its own.
 */
export async function prefetchLobbyRows(
  queryClient: QueryClient,
  lobbies: readonly MatchBrowseSummary[],
  viewerId: string | null,
): Promise<void> {
  await Promise.all(
    lobbies
      .slice(0, ROW_PREFETCH)
      .flatMap((lobby) => [
        queryClient
          .ensureQueryData(mapCatalogEntryQueryOptions(lobby.mapId, lobby.mapRevision))
          .catch(() => undefined),
        isSeatedIn(lobby, viewerId)
          ? queryClient
              .ensureQueryData(matchDetailQueryOptions(lobby.matchId, null))
              .catch(() => undefined)
          : null,
      ]),
  );
}

/** Whether the viewer holds a seat in this open lobby. */
export function isSeatedIn(lobby: MatchBrowseSummary, viewerId: string | null): boolean {
  return viewerId !== null && lobby.seats.some((seat) => seat.userId === viewerId);
}
