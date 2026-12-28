import { useQuery } from "@tanstack/react-query";
import { coRoster, getCoById } from "#/co_roster.ts";
import { myMatchesQueryOptions } from "#/matches/matches.queries.ts";
import type { MyMatchSummary } from "#/matches/schemas.ts";

/** Andy, the game's own first CO, for a player with no commander on record. */
export const FIRST_CO_ID = 1;

/** The seat the viewer last chose a commander for, among those `isAllowed` takes. */
export function lastPick(
  matches: readonly MyMatchSummary[],
  isAllowed: (coId: number) => boolean = () => true,
) {
  return matches
    .flatMap((match) => match.viewerParticipants)
    .filter((seat) => seat.coId !== null && isAllowed(seat.coId))
    .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt))[0];
}

interface OpeningCoLimits {
  bannedCoIds?: ReadonlySet<number>;
  /** The match being set up, whose own seat does not count as an earlier pick. */
  exceptMatchId?: string;
}

/**
 * The commander a seat opens on, so a briefing leads with a face rather than
 * an empty box: the one the player last chose in another ongoing match, else Andy,
 * else the first CO the match allows. Null only when every CO is banned.
 */
export function openingCoId(
  matches: readonly MyMatchSummary[],
  { bannedCoIds, exceptMatchId }: OpeningCoLimits = {},
): number | null {
  const isAllowed = (coId: number) => getCoById(coId) !== null && !bannedCoIds?.has(coId);
  const others = matches.filter((match) => match.matchId !== exceptMatchId);
  return (
    lastPick(others, isAllowed)?.coId ??
    (isAllowed(FIRST_CO_ID) ? FIRST_CO_ID : coRoster.find((co) => isAllowed(co.awbwId))?.awbwId) ??
    null
  );
}

/**
 * `openingCoId` from the viewer's matches, once they are read. Undefined while
 * the list is on its way, so a caller does not settle on Andy a moment before
 * the player's own last pick arrives.
 */
export function useOpeningCo({
  isEnabled = true,
  ...limits
}: OpeningCoLimits & { isEnabled?: boolean }): number | null | undefined {
  const { data, isError } = useQuery({ ...myMatchesQueryOptions(), enabled: isEnabled });
  if (!isEnabled || (!data && !isError)) return undefined;
  return openingCoId(data?.matches ?? [], limits);
}
