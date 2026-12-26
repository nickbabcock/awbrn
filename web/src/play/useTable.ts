import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect } from "react";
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
 * which the list of matches does not carry. A lobby's is read only on request.
 */
export function useTable(
  match: MyMatchSummary,
  { readsLobby = false }: { readsLobby?: boolean } = {},
): {
  near: FrontArmy;
  far: (FrontArmy & { name: string }) | null;
  others: FrontArmy[];
} {
  const isRead = readsLobby || (match.phase !== "lobby" && match.phase !== "draft");
  const queryClient = useQueryClient();
  const detailOptions = matchDetailQueryOptions(match.matchId, null);
  const { data: detail } = useQuery({ ...detailOptions, enabled: isRead });
  // The list hears of a match's start; its record, which names the enemy, does not.
  const isOutdated = isRead && detail !== undefined && detail.phase !== match.phase;
  useEffect(() => {
    if (!isOutdated) return;
    const { queryKey } = matchDetailQueryOptions(match.matchId, null);
    void queryClient.invalidateQueries({ queryKey });
  }, [isOutdated, match.matchId, queryClient]);
  const own =
    match.viewerParticipants.find((seat) => seat.slotIndex === match.activeSlotIndex) ??
    match.viewerParticipants[0];
  const seated = own ? seatArmy(own) : HIDDEN_ARMY;
  // Until a commander is picked, the one the seat will open on stands there. In a ranked match
  // that would read as a pick the player has made, so nobody does.
  const isUnpicked = match.phase === "pending" && seated.coKey === null;
  const { data: mine } = useQuery({
    ...myMatchesQueryOptions(),
    enabled: own !== undefined && own.coId === null && !isUnpicked,
  });
  const near: FrontArmy = isUnpicked
    ? { ...seated, isAwaited: true }
    : seated.coKey === null && mine
      ? {
          ...seated,
          coKey:
            getCoById(
              openingCoId(mine.matches, {
                bannedCoIds: new Set(match.settings.bannedCoIds),
                exceptMatchId: match.matchId,
              }),
            )?.key ?? null,
        }
      : seated;
  if (!isRead || !detail) return { near, far: null, others: [] };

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
