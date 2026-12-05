import { getCoAbilities } from "#/co_abilities.ts";
import type { BoardMoment, PlayerRosterSnapshot } from "#/wasm/awbrn_wasm.js";

/** What a moment says, and in which army's color. */
export interface MomentWords {
  text: string;
  /** The army's faction code, for its color, or null when it is not known. */
  factionCode: string | null;
  /** What a screen reader hears of it, or null when the page says it already. */
  announcement: string | null;
}

/**
 * The words of a turn beginning ("Day 4 · Ash") or of a power going up
 * ("Ash · Covering Fire"). A seat the page cannot name, as on a planner's
 * board, is called by its army.
 */
export function momentWords(
  moment: BoardMoment,
  roster: PlayerRosterSnapshot | null,
  nameOf?: (playerId: number) => string | null,
): MomentWords {
  const entry = roster?.players.find((player) => player.playerId === moment.playerId) ?? null;
  const name = nameOf?.(moment.playerId) ?? entry?.displayFactionName ?? "Next army";
  const factionCode = entry?.displayFactionCode ?? null;
  if (moment.kind === "turn") {
    // The page says whose turn it is already.
    return { text: `Day ${moment.day} · ${name}`, factionCode, announcement: null };
  }
  const abilities = entry?.coKey ? getCoAbilities(entry.coKey) : null;
  const isSuper = moment.kind === "superPower";
  const power = (isSuper ? abilities?.superPower : abilities?.power)?.name;
  const level = isSuper ? "Super CO Power" : "CO Power";
  return {
    text: `${name} · ${power ?? level}`,
    factionCode,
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
