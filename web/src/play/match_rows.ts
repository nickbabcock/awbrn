import { myMatchPhaseRank, needsViewerAction } from "#/matches/my_matches.ts";
import type { MyMatchSummary } from "#/matches/schemas.ts";
import type { RankedOverview } from "#/matchmaking/ranked_overview.server.ts";

/** What the ranked overview knows of the viewer's matches that the list of them does not. */
export interface RankedMatchFacts {
  /** The window each pending pairing has to be confirmed in, by match. */
  confirmDeadlines: ReadonlyMap<string, number>;
  /** The name of the map each ranked match, pending or in play, is titled by. */
  rankedMaps: ReadonlyMap<string, string>;
}

export function rankedMatchFacts(ranked: RankedOverview | undefined): RankedMatchFacts {
  const pending = ranked?.pools.flatMap((pool) => pool.pending) ?? [];
  const inPlay = ranked?.pools.flatMap((pool) => pool.inPlay) ?? [];
  return {
    confirmDeadlines: new Map(pending.map((game) => [game.matchId, Date.parse(game.deadlineAt)])),
    rankedMaps: new Map([...pending, ...inPlay].map((game) => [game.matchId, game.mapName])),
  };
}

/** One of the viewer's matches, with what its row needs to say. */
export interface MatchRowData {
  match: MyMatchSummary;
  /** The match waits on the viewer. */
  isOwed: boolean;
  /** The map a ranked match is titled by; null for any other match. */
  mapName: string | null;
  /**
   * When the clock that matters runs out: the open turn (whoever holds it),
   * or a pairing's confirmation window. Null when nothing is running.
   */
  deadlineAt: number | null;
}

/**
 * The viewer's matches, owed first and soonest deadline first, then the rest
 * in the order the match list ranks phases.
 */
export function orderMatchRows(
  matches: readonly MyMatchSummary[],
  { confirmDeadlines, rankedMaps }: RankedMatchFacts,
): MatchRowData[] {
  return matches
    .map((match): MatchRowData => {
      const isOwed = needsViewerAction(match);
      const deadlineAt =
        match.phase === "active" && match.turnDeadlineAt !== null
          ? Date.parse(match.turnDeadlineAt)
          : match.phase === "pending"
            ? (confirmDeadlines.get(match.matchId) ?? null)
            : null;
      const mapName = rankedMaps.get(match.matchId) ?? null;
      return { match, isOwed, mapName, deadlineAt };
    })
    .sort((left, right) => {
      if (left.isOwed !== right.isOwed) return left.isOwed ? -1 : 1;
      if (left.deadlineAt !== null && right.deadlineAt !== null) {
        return left.deadlineAt - right.deadlineAt;
      }
      if (left.deadlineAt !== null) return -1;
      if (right.deadlineAt !== null) return 1;
      return myMatchPhaseRank(left.match.phase) - myMatchPhaseRank(right.match.phase);
    });
}

/**
 * A ranked match is titled by its map; any other by the name its host gave it. One still to
 * confirm is called ranked beside its title.
 */
export function rowTitle({ mapName, match }: Pick<MatchRowData, "mapName" | "match">): string {
  if (mapName === null) return match.name;
  return match.phase === "pending" ? mapName : `Ranked, ${mapName}`;
}

/** The one key a match row carries. */
export function matchKeyLabel(row: Pick<MatchRowData, "match" | "isOwed">): string {
  switch (row.match.phase) {
    case "active":
      return row.isOwed ? "Play turn" : "Watch";
    case "pending":
      return row.isOwed ? "Pick commander" : "Open";
    default:
      return "Open";
  }
}
