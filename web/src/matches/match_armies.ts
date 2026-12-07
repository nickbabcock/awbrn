import { getCoPortraitByAwbwId } from "#/components/co_portraits.ts";
import { getFactionById } from "#/factions.ts";
import type { MatchParticipantSnapshot } from "#/matches/schemas.ts";
import type { PlayerRosterEntry, PlayerRosterSnapshot } from "#/wasm/awbrn_wasm.js";
import type { OwnerNames } from "./log_line.ts";

/**
 * A seat, and whatever the engine currently knows about it.
 *
 * The seats are known from the match record before the board is running, so the
 * armies list is built from the record and the engine's statistics are merged in
 * as they arrive. The list therefore never starts empty and never reflows.
 *
 * A finished match reads the same way as a live one: the record still names the
 * seats and the engine still reports the statistics, so both pages describe
 * their armies from here rather than each from a copy of its own.
 */
export interface MatchArmy {
  entry: PlayerRosterEntry;
  hasLiveStats: boolean;
  isActive: boolean;
  name: string;
  /** The person holding the seat, whose profile the army sheet opens; null for the server's seat. */
  userId: string | null;
}

/** What an army is called by: its seat, its player, and its names. */
export type CalledArmy = Pick<MatchArmy, "name" | "userId"> & {
  entry: Pick<PlayerRosterEntry, "playerId" | "displayFactionName">;
};

/**
 * The name an army is called by in what is said of it: its player's, unless
 * that player holds more than one seat, as in a hotseat match, where the
 * player's name tells none of them apart and the army's own name does.
 */
export function callName(army: CalledArmy, armies: readonly CalledArmy[]): string {
  return holdsSeveralSeats(army.userId, armies)
    ? army.entry.displayFactionName || army.name
    : army.name;
}

/** {@link callName} for the army in `slot`, or null when there is none. */
export function callNameOf(armies: readonly CalledArmy[], slot: number | null): string | null {
  const army = armies.find((candidate) => candidate.entry.playerId === slot);
  return army ? callName(army, armies) : null;
}

/**
 * The name a log line gives the player who owns a unit: {@link callNameOf}
 * the seat, which is what the engine's player id spells.
 */
export function ownerNames(armies: readonly MatchArmy[]): OwnerNames {
  return (owner) => callNameOf(armies, Number(owner));
}

/**
 * The seat whose units the viewer reads as "yours": their own, and none for a
 * watcher or for one account in several seats, where "your" would tell none
 * of them apart.
 */
export function yourSeat(
  viewer: MatchArmy | undefined,
  armies: readonly MatchArmy[],
): number | null {
  if (viewer === undefined || holdsSeveralSeats(viewer.userId, armies)) return null;
  return viewer.entry.playerId;
}

/** Whether one account holds more than one of the seats. */
export function holdsSeveralSeats(
  userId: string | null,
  armies: readonly Pick<MatchArmy, "userId">[],
): boolean {
  return userId !== null && armies.filter((army) => army.userId === userId).length > 1;
}

export function buildArmies(
  participants: MatchParticipantSnapshot[],
  playerRoster: PlayerRosterSnapshot | null,
  teams: readonly number[] = [],
): MatchArmy[] {
  const liveEntries = new Map(
    (playerRoster?.players ?? []).map((player) => [player.playerId, player]),
  );

  return participants.map((participant, index) => {
    const liveEntry = liveEntries.get(participant.slotIndex);

    return {
      entry: liveEntry ?? seatEntry(participant, index, teams[participant.slotIndex]),
      hasLiveStats: liveEntry !== undefined,
      isActive: playerRoster?.activePlayerId === participant.slotIndex,
      name: participant.userName,
      userId: participant.userId,
    };
  });
}

/**
 * The one seat the match record gives this account, or null. A hotseat account
 * holds several, and only a live connection can say which of them is up.
 */
export function recordedSeat(
  participants: MatchParticipantSnapshot[],
  userId: string | null,
): number | null {
  if (userId === null) return null;
  const seats = participants.filter((participant) => participant.userId === userId);
  return seats.length === 1 ? seats[0]!.slotIndex : null;
}

/**
 * A seat as the match record describes it, with every statistic still unknown.
 * The readouts render their own "--" until the engine reports real values.
 */
function seatEntry(
  participant: MatchParticipantSnapshot,
  index: number,
  team: number | undefined,
): PlayerRosterEntry {
  const faction = getFactionById(participant.factionId);
  const factionCode = faction?.code ?? "os";
  const factionName = faction?.displayName ?? "Orange Star";
  const portrait = getCoPortraitByAwbwId(participant.coId);

  return {
    playerId: participant.slotIndex,
    userId: 0,
    turnOrder: index,
    team: team === undefined ? undefined : `team-${team}`,
    eliminated: false,
    actualFactionCode: factionCode,
    actualFactionName: factionName,
    displayFactionCode: factionCode,
    displayFactionName: factionName,
    factionCode,
    factionName,
    coKey: portrait?.key,
    coName: portrait?.displayName,
    tagCoKey: undefined,
    tagCoName: undefined,
    powerCharge: undefined,
    copCost: undefined,
    scopCost: undefined,
    powerStarCharge: undefined,
    activePower: undefined,
    stats: {
      funds: undefined,
      income: undefined,
      unitCount: undefined,
      unitValue: undefined,
      properties: undefined,
      comTowers: undefined,
      labs: undefined,
    },
  };
}
