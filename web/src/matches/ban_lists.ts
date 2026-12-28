/**
 * Bans per seat, of COs or of unit kinds.
 *
 * One list holds for every seat (All) and each seat may add its own. A seat's
 * bans are the union, so nothing overrides anything, and a seat's own list
 * never repeats All.
 */

import { slotsOn } from "./teams.ts";

/** What may be banned. */
export interface BanCatalog<T> {
  /** The ids as a match stores them: known ones, once each, in one order. */
  list: (ids: Iterable<T>) => T[];
  /** Whether a seat with these bans keeps enough to play. */
  leavesEnough: (banned: ReadonlySet<T>) => boolean;
}

/** All, and every seat's own list, one per seat. */
export interface BanDraft<T = number> {
  all: T[];
  seats: T[][];
}

export function draftOf<T>(
  all: readonly T[],
  seats: readonly (readonly T[])[] | undefined,
  seatCount: number,
): BanDraft<T> {
  return {
    all: [...all],
    seats: Array.from({ length: seatCount }, (_, slotIndex) => [...(seats?.[slotIndex] ?? [])]),
  };
}

/** The seats' own lists as a match stores them: nothing when no seat adds a ban. */
export function storedSeats<T>(seats: readonly (readonly T[])[]): T[][] | undefined {
  return seats.some((list) => list.length > 0) ? seats.map((list) => [...list]) : undefined;
}

/** One seat's own list as it is stored: apart from All. */
export function ownList<T>(catalog: BanCatalog<T>, ids: Iterable<T>, all: Iterable<T>): T[] {
  const inAll = new Set(all);
  return catalog.list(ids).filter((id) => !inAll.has(id));
}

/**
 * The bans as a new match stores them: one setting, one representation.
 *
 * What every seat bans is moved into All. This happens only as the match is
 * made: once the lobby opens, All is fixed and edits reach only seat lists.
 */
export function canonicalDraft<T>(catalog: BanCatalog<T>, draft: BanDraft<T>): BanDraft<T> {
  const seats = draft.seats.map((list) => ownList(catalog, list, draft.all));
  const [first = [], ...rest] = seats;
  const all = catalog.list([
    ...draft.all,
    ...first.filter((id) => rest.every((list) => list.includes(id))),
  ]);
  return { all, seats: seats.map((list) => ownList(catalog, list, all)) };
}

/** Whether every seat has the same bans, so one list says them. */
export function isDraftAlike<T>({ seats }: BanDraft<T>): boolean {
  const [first = [], ...rest] = seats;
  return rest.every(
    (list) => list.length === first.length && list.every((id) => first.includes(id)),
  );
}

/**
 * Ban or lift ids, for All (`"all"`) or for some seats.
 *
 * A ban lands one id at a time, and only on a seat that keeps enough after
 * it: a press never empties a seat, it just leaves the last one unpressed. A
 * ban for All needs that of every seat, and takes the id out of their own
 * lists so the two never overlap.
 */
export function setDraftBans<T>(
  catalog: BanCatalog<T>,
  draft: BanDraft<T>,
  target: "all" | readonly number[],
  ids: readonly T[],
  isBanned: boolean,
): BanDraft<T> {
  const all = new Set(draft.all);
  const seats = draft.seats.map((list) => new Set(list));
  const union = (slotIndex: number) => new Set([...all, ...seats[slotIndex]!]);
  for (const id of ids) {
    if (target === "all") {
      if (!isBanned) {
        all.delete(id);
        continue;
      }
      if (!seats.every((_, slotIndex) => catalog.leavesEnough(union(slotIndex).add(id)))) continue;
      all.add(id);
      for (const list of seats) list.delete(id);
      continue;
    }
    for (const slotIndex of target) {
      const list = seats[slotIndex]!;
      if (!isBanned) list.delete(id);
      else if (!all.has(id) && catalog.leavesEnough(union(slotIndex).add(id))) list.add(id);
    }
  }
  return { all: catalog.list(all), seats: seats.map((list) => catalog.list(list)) };
}

/** Seats that share a side and an own list, and that list: what sets them apart, then what the side shares. */
export interface OwnLine<T> {
  /** The side, or null in a free-for-all. */
  team: number | null;
  slots: number[];
  apart: T[];
  shared: T[];
}

/** One line per distinct own list, in turn order of each line's first seat. */
export function ownLines<T>(
  seats: readonly (readonly T[])[],
  teams: readonly number[],
  arrange: (ids: readonly T[]) => T[],
): OwnLine<T>[] {
  const lines = new Map<string, { team: number | null; slots: number[] }>();
  seats.forEach((own, slotIndex) => {
    const team = teams[slotIndex] ?? null;
    const key = `${team}:${arrange(own).join()}`;
    const line = lines.get(key);
    if (line) line.slots.push(slotIndex);
    else lines.set(key, { team, slots: [slotIndex] });
  });
  return [...lines.values()].map(({ team, slots }) => {
    const side = team === null ? [] : slotsOn(teams, team);
    const isSideWide = (id: T) =>
      side.length > 1 && side.every((slot) => seats[slot]?.includes(id) ?? false);
    const mine = arrange(seats[slots[0]!]!);
    return {
      team,
      slots,
      apart: mine.filter((id) => !isSideWide(id)),
      shared: mine.filter(isSideWide),
    };
  });
}
