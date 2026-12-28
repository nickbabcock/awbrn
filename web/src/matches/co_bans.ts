/**
 * CO bans, per seat.
 *
 * A match keeps one list for every seat (All, `bannedCoIds`) and each seat may
 * add its own (`seatBannedCoIds`, by slot index). A seat's bans are the union,
 * so nothing overrides anything. A seat's own list never repeats All, and each
 * seat always keeps at least one CO.
 */

import { coRoster, isKnownCoId } from "#/co_roster.ts";
import {
  canonicalDraft,
  draftOf,
  isDraftAlike,
  ownLines,
  ownList,
  setDraftBans,
  storedSeats,
  type BanCatalog,
  type BanDraft,
} from "./ban_lists.ts";

/** All, and each seat's own additions by slot index. */
export interface SeatBanLists {
  bannedCoIds: readonly number[];
  seatBannedCoIds?: readonly (readonly number[])[];
}

/** Whether a seat with these bans still has a CO to choose. */
export function leavesACo(banned: ReadonlySet<number>): boolean {
  return coRoster.some((co) => !banned.has(co.awbwId));
}

const coBans: BanCatalog<number> = {
  list: (coIds) => [...new Set(coIds)].filter(isKnownCoId).sort((left, right) => left - right),
  leavesEnough: leavesACo,
};

/** One seat's own list as it is stored: known, once each, ascending, and apart from All. */
export function ownBans(coIds: Iterable<number>, all: Iterable<number>): number[] {
  return ownList(coBans, coIds, all);
}

/** Every CO this seat may not take. */
export function seatBans(lists: SeatBanLists, slotIndex: number): Set<number> {
  return new Set([...lists.bannedCoIds, ...(lists.seatBannedCoIds?.[slotIndex] ?? [])]);
}

/** The bans as a new match stores them (`canonicalDraft`). */
export function canonicalBans(
  lists: SeatBanLists,
  seatCount: number,
): { bannedCoIds: number[]; seatBannedCoIds: number[][] | undefined } {
  const { all, seats } = canonicalDraft(coBans, banDraft(lists, seatCount));
  return { bannedCoIds: all, seatBannedCoIds: storedSeats(seats) };
}

/** Whether every seat has the same bans, so All alone says them. */
export function seatsAlike(lists: SeatBanLists, seatCount: number): boolean {
  return isDraftAlike(banDraft(lists, seatCount));
}

export function banDraft(lists: SeatBanLists, seatCount: number): BanDraft {
  return draftOf(lists.bannedCoIds, lists.seatBannedCoIds, seatCount);
}

/** Ban or lift COs (`setDraftBans`). Each seat always keeps one. */
export function setBans(
  draft: BanDraft,
  target: "all" | readonly number[],
  coIds: readonly number[],
  isBanned: boolean,
): BanDraft {
  return setDraftBans(coBans, draft, target, coIds, isBanned);
}

/** One line of the read-back: seats that share a side and a list. */
export interface BanLine {
  /** The side, or null in a free-for-all. */
  team: number | null;
  slots: number[];
  /** Own bans first, then those the whole side shares, then All. */
  coIds: number[];
  /** Where the All group starts in `coIds`. */
  allStart: number;
}

/**
 * The read-back: one line per distinct list (per side and list in a team
 * match), in turn order of each line's first seat. Each line starts with what
 * sets it apart from the rest.
 */
export function banLines(
  lists: SeatBanLists,
  teams: readonly number[],
  seatCount: number,
  order: (coId: number) => number,
): BanLine[] {
  const arrange = (coIds: readonly number[]) =>
    [...coIds].sort((left, right) => order(left) - order(right));
  const { all, seats } = banDraft(lists, seatCount);
  return ownLines(seats, teams, arrange).map(({ team, slots, apart, shared }) => ({
    team,
    slots,
    coIds: [...apart, ...shared, ...arrange(all)],
    allStart: apart.length + shared.length,
  }));
}
