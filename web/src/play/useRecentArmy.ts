import { useQuery } from "@tanstack/react-query";
import { myMatchesQueryOptions } from "#/matches/matches.queries.ts";
import type { FrontArmy } from "#/play/FrontLine.tsx";
import { seatArmy } from "#/play/useTable.ts";

/** The army a player is shown as before any match gives them one: Andy, of Orange Star. */
const FIRST_ARMY: FrontArmy = { coKey: "andy", factionCode: "os" };

/** The army and commander the viewer chose last in an ongoing match. */
export function useRecentArmy(): FrontArmy {
  const { data } = useQuery(myMatchesQueryOptions());
  const last = data?.matches
    .flatMap((match) => match.viewerParticipants)
    .filter((seat) => seat.coId !== null)
    .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt))[0];
  return last ? seatArmy(last) : FIRST_ARMY;
}
