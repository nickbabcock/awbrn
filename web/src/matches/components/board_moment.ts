import { getCoAbilities } from "#/co_abilities.ts";
import type { BoardMoment, PlayerRosterSnapshot } from "#/wasm/awbrn_wasm.js";

/**
 * Whose turn is named as it begins: everybody's, the viewer's own, or nobody's
 * where the page already says it large.
 */
export type MomentNames = "all" | "own" | "none";

/** What a moment says, and for which army. */
export interface MomentWords {
  /** The power's name, or whose turn begins where that is named. */
  title: string | null;
  /** The day, as its first turn begins. */
  day: string | null;
  /** The army's faction code, for its color, or null when it is not known. */
  factionCode: string | null;
  /** The commander whose power went up. */
  coKey: string | null;
  /** What a screen reader hears of it, or null when the page says it already. */
  announcement: string | null;
}

/**
 * The words of a turn beginning, or of a power going up. A seat the page
 * cannot name, as on a planner's board, is called by its army.
 */
export function momentWords(
  moment: BoardMoment,
  roster: PlayerRosterSnapshot | null,
  {
    nameOf,
    names,
    yourSeat = null,
  }: {
    nameOf?: (playerId: number) => string | null;
    names: MomentNames;
    yourSeat?: number | null;
  },
): MomentWords {
  const entry = roster?.players.find((player) => player.playerId === moment.playerId) ?? null;
  const name = nameOf?.(moment.playerId) ?? entry?.displayFactionName ?? "Next army";
  const factionCode = entry?.displayFactionCode ?? null;
  if (moment.kind === "turn") {
    const isYours = moment.playerId === yourSeat;
    const isNamed = names === "all" || (names === "own" && isYours);
    return {
      title: isNamed ? (isYours ? "Your turn" : name) : null,
      day: moment.newDay ? `Day ${moment.day}` : null,
      factionCode,
      coKey: null,
      // The page says whose turn it is already.
      announcement: null,
    };
  }
  const abilities = entry?.coKey ? getCoAbilities(entry.coKey) : null;
  const isSuper = moment.kind === "superPower";
  const power = (isSuper ? abilities?.superPower : abilities?.power)?.name;
  const level = isSuper ? "Super CO Power" : "CO Power";
  return {
    title: power ?? level,
    day: null,
    factionCode,
    coKey: entry?.coKey ?? null,
    announcement: power ? `${name}'s ${level}, ${power}.` : `${name}'s ${level}.`,
  };
}

/**
 * The count of `moment` when it is news to a board put up after
 * `seenBefore` moments were marked, or null: one marked before belongs to
 * the board that was there, or was seen already.
 */
export function freshMoment(moment: { count: number } | null, seenBefore: number): number | null {
  return moment !== null && moment.count > seenBefore ? moment.count : null;
}
