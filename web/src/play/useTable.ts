import { useQuery } from "@tanstack/react-query";
import { getCoById } from "#/co_roster.ts";
import { getFactionById } from "#/factions.ts";
import { hiddenOpponentUserId } from "#/matches/match_visibility.ts";
import { matchDetailQueryOptions, myMatchesQueryOptions } from "#/matches/matches.queries.ts";
import type { MyMatchSummary } from "#/matches/schemas.ts";
import { facing } from "#/play/facing.ts";
import type { FrontArmy } from "#/play/FrontLine.tsx";
import { openingCoId } from "#/play/opening_co.ts";

/** A seat as the army that stands for it. */
export function seatArmy(seat: { coId: number | null; factionId: number }): FrontArmy {
  return {
    coKey: getCoById(seat.coId)?.key ?? null,
    factionCode: getFactionById(seat.factionId)?.code ?? null,
  };
}

/** An enemy a ranked pairing has not named yet. */
export const HIDDEN_ARMY: FrontArmy = { coKey: null, factionCode: null };

/**
 * The two armies a match is shown as. The enemy comes from the match's record,
 * which the list of matches does not carry; a lobby still filling has none.
 */
export function useTable(match: MyMatchSummary): {
  near: FrontArmy;
  far: (FrontArmy & { name: string }) | null;
  others: FrontArmy[];
} {
  const isFilling = match.phase === "lobby" || match.phase === "draft";
  const { data: detail } = useQuery({
    ...matchDetailQueryOptions(match.matchId, null),
    enabled: !isFilling,
  });
  const own =
    match.viewerParticipants.find((seat) => seat.slotIndex === match.activeSlotIndex) ??
    match.viewerParticipants[0];
  const seated = own ? seatArmy(own) : HIDDEN_ARMY;
  // Until a commander is picked, the one the seat will open on stands there.
  const { data: mine } = useQuery({
    ...myMatchesQueryOptions(),
    enabled: own !== undefined && own.coId === null,
  });
  const near: FrontArmy =
    seated.coKey === null && mine
      ? {
          ...seated,
          coKey:
            getCoById(openingCoId(mine.matches, new Set(match.settings.bannedCoIds), match.matchId))
              ?.key ?? null,
        }
      : seated;
  if (isFilling || !detail) return { near, far: null, others: [] };

  const table = facing({
    activeSlot: match.activeSlotIndex,
    ownSlots: match.viewerParticipants.map((seat) => seat.slotIndex),
    seats: detail.participants,
    teams: match.settings.teams,
  });
  const far = table.far;
  const isHidden = far !== null && far.userId === hiddenOpponentUserId(far.slotIndex);
  return {
    near,
    far:
      far === null
        ? null
        : isHidden
          ? { ...HIDDEN_ARMY, name: "" }
          : { ...seatArmy(far), name: far.userName },
    others: table.others.map(seatArmy),
  };
}
