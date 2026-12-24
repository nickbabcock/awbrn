import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { useState } from "react";
import { defaultFactionIdForSlot, getFactionById } from "#/factions.ts";
import { mapRevisionQueryOptions } from "#/maps/maps.queries.ts";
import type { MapCatalogEntry } from "#/maps/schemas.ts";
import { createMatchFn, mutateMatchFn } from "#/matches/matches.functions.ts";
import { invalidateMatchLists } from "#/matches/matches.keys.ts";
import { matchDetailQueryOptions } from "#/matches/matches.queries.ts";
import {
  defaultMatchClock,
  type AiProfileId,
  type MatchMutationRequest,
} from "#/matches/schemas.ts";

/** Funds a quick match starts with, as New match offers them. */
const QUICK_MATCH_FUNDS = 1000;
/** The seat the player takes; the CPU takes the other. */
const PLAYER_SLOT = 0;
const CPU_SLOT = 1;

/** A match against the CPU on `map`, started in one press. */
export function useCpuMatch({
  coId,
  map,
  tier,
}: {
  coId: number;
  map: MapCatalogEntry;
  tier: AiProfileId;
}) {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const revisionOptions = mapRevisionQueryOptions(map.mapId, map.revision);
  const revisionQuery = useQuery(revisionOptions);
  const document = revisionQuery.data;
  const [hasStartFailed, setHasStartFailed] = useState(false);
  const [isStarting, setIsStarting] = useState(false);

  /**
   * Creates the match with the CPU seated, then readies the other seat, which starts it. A
   * failure after that opens its lobby rather than leaving a second match behind a retry.
   */
  async function start(): Promise<void> {
    setHasStartFailed(false);
    setIsStarting(true);
    let revision: { slotFactionIds: readonly number[] };
    try {
      revision = document ?? (await queryClient.fetchQuery(revisionOptions));
    } catch {
      setIsStarting(false);
      return;
    }
    const factionId = seatFaction(revision, PLAYER_SLOT);
    const refreshLists = () => invalidateMatchLists(queryClient);
    let matchId: string | null = null;
    try {
      const created = await createMatchFn({
        data: {
          name: map.name,
          map: { mapId: map.mapId, revision: map.revision },
          isPrivate: true,
          settings: {
            fogEnabled: false,
            startingFunds: QUICK_MATCH_FUNDS,
            hotseatEnabled: false,
            bannedCoIds: [],
            clock: defaultMatchClock,
          },
          aiSeats: [{ slotIndex: CPU_SLOT, profileId: tier }],
        },
      });
      matchId = created.matchId;
      const joinSlug = created.joinSlug;
      const seat = (action: MatchMutationRequest) =>
        mutateMatchFn({ data: { matchId: created.matchId, action } });
      await seat({ action: "join", slotIndex: PLAYER_SLOT, factionId, joinSlug });
      await seat({ action: "updateParticipant", slotIndex: PLAYER_SLOT, coId, joinSlug });
      await seat({ action: "updateParticipant", slotIndex: PLAYER_SLOT, ready: true, joinSlug });
      await queryClient.invalidateQueries({
        queryKey: matchDetailQueryOptions(matchId, null).queryKey,
      });
      await navigate({ to: "/matches/$matchId", params: { matchId } });
      // After leaving: home would show the new match for a moment first.
      void refreshLists();
    } catch {
      setIsStarting(false);
      if (matchId !== null) {
        await refreshLists();
        await navigate({ to: "/matches/$matchId", params: { matchId } });
        return;
      }
      setHasStartFailed(true);
    }
  }

  return {
    /** The armies the two seats fly on this map. */
    playerFaction: getFactionById(seatFaction(document, PLAYER_SLOT))?.code ?? null,
    cpuFaction: getFactionById(seatFaction(document, CPU_SLOT))?.code ?? null,
    // Once the terrain fails the key stays pressable, and fetches it again.
    isKeyDisabled: isStarting || revisionQuery.isPending,
    isStarting,
    problem: hasStartFailed ? ("start" as const) : revisionQuery.isError ? ("map" as const) : null,
    retryMap: async () => {
      await revisionQuery.refetch();
    },
    start,
  };
}

/** The army a seat flies on the map, or the seat's default before the map arrives. */
function seatFaction(
  document: { slotFactionIds: readonly number[] } | undefined,
  slot: number,
): number {
  return document?.slotFactionIds[slot] ?? defaultFactionIdForSlot(slot);
}
