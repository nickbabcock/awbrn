import { useQuery } from "@tanstack/react-query";
import { myMatchesQueryOptions } from "#/matches/matches.queries.ts";
import type { FrontArmy } from "#/play/FrontLine.tsx";
import { lastPick } from "#/play/opening_co.ts";
import { seatArmy } from "#/play/useTable.ts";

/** The army a player is shown as before any match gives them one: Andy, of Orange Star. */
const FIRST_ARMY: FrontArmy = { coKey: "andy", factionCode: "os" };

/** The army and commander the viewer chose last in an ongoing match. */
export function useRecentArmy(): FrontArmy {
  const { data } = useQuery(myMatchesQueryOptions());
  const last = lastPick(data?.matches ?? []);
  return last ? seatArmy(last) : FIRST_ARMY;
}
