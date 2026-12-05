import type { Terrain, UnitKind } from "#/wasm/awbrn_wasm.js";

/**
 * Reading a game's outline as a log.
 *
 * The outline holds one boundary for each moment the game can be read at, the
 * opening included, so boundary `k` is the game after `k` actions and action
 * `k` is the one that reached it. A log line is an action: the day it was
 * taken on, its number within that day, and who took it.
 */
export interface LogBoundary {
  /** The day the game is on at this boundary. */
  day: number;
  /** The seat whose action reached this boundary; absent at the opening. */
  actingSlot: number | null;
  /** What the action was, where the outline can say. */
  summary?: ActionSummary | null;
}

/**
 * One action in a line: the unit that took it, what it did, to what, and the
 * tile it happened on. The verb is in the past tense and reads after the unit
 * (`Recon` `Attacked` `your Infantry`), or after the army where the army
 * acted (`Built`, `Ended turn`). An action that happens nowhere on the board
 * (ending a turn, a power) has no tile.
 */
export interface ActionSummary {
  unit: UnitKind | null;
  verb: string;
  /** What the action was done to, as words: `Infantry`, `your Tank`, `City`. */
  object?: string;
  /**
   * Whose `object` is, where the line names its player but the host that
   * said it knows no player's name: the page names them (`Misty's Tank`).
   */
  objectOwner?: string;
  /**
   * What the action befell, as words, where the seat did not see what took
   * it: `your APC`. The line is then said of it: `Your APC hit`.
   */
  subject?: string;
  tile: { x: number; y: number } | null;
}

/** A property's name as the tile readout says it. */
const PROPERTY_NAMES: Partial<Record<Terrain, string>> = {
  airport: "Airport",
  base: "Base",
  city: "City",
  "com-tower": "Com Tower",
  hq: "HQ",
  lab: "Lab",
  port: "Port",
};

export function propertyName(terrain: Terrain): string {
  return PROPERTY_NAMES[terrain] ?? "property";
}

export interface LogLine {
  /** The boundary the action reached, which is where reading it lands. */
  index: number;
  /** Its number within its day, from 1. */
  number: number;
  day: number;
  actingSlot: number | null;
  summary: ActionSummary | null;
}

/**
 * The day action `index` was taken on. The opening has no action, so it reads
 * as its own day.
 */
export function actionDay(boundaries: readonly LogBoundary[], index: number): number | null {
  if (boundaries.length === 0) return null;
  const clamped = Math.min(Math.max(index, 0), boundaries.length - 1);
  // An action that ends the last turn of a day lands on the next day, but it
  // was taken on the day before it.
  const before = boundaries[clamped === 0 ? 0 : clamped - 1];
  return before?.day ?? null;
}

/**
 * Where a review of the past stands, for the heading that replaces whose turn
 * it is: `Reviewing · Day 1 · Ash · 3/6`. The army is the one whose action
 * is being read; the opening names none.
 */
export function reviewHeading(
  boundaries: readonly LogBoundary[],
  index: number,
  nameOf: (slot: number) => string | null,
  /** Leave out `k/n` where the review's own bar says it beside the heading. */
  isPositionShown = true,
): string {
  const day = actionDay(boundaries, index);
  const slot = boundaries[index]?.actingSlot ?? null;
  const name = slot === null ? null : nameOf(slot);
  const total = Math.max(boundaries.length - 1, 0);
  return [
    "Reviewing",
    day === null ? null : `Day ${day}`,
    name,
    isPositionShown ? `${Math.min(Math.max(index, 0), total)}/${total}` : null,
  ]
    .filter((part) => part !== null)
    .join(" · ");
}

/** What a live match's outline says of each moment: the turn it is, too. */
export interface TurnBoundary {
  day: number;
  actingSlot: number | null;
  /** The seat holding the turn here; absent once the match is over. */
  activeSlot: number | null;
}

/**
 * A live match's outline as a log. The match says who acted but not what they
 * did, except that an action handing the turn on is plainly the turn's end,
 * which the log says as a replay does.
 */
export function turnLogBoundaries(boundaries: readonly TurnBoundary[]): LogBoundary[] {
  return boundaries.map((boundary, index) => {
    const before = boundaries[index - 1];
    const endsTurn =
      before !== undefined &&
      boundary.actingSlot !== null &&
      // A match that ends has no next turn: its last action won it.
      boundary.activeSlot !== null &&
      boundary.activeSlot !== before.activeSlot;
    return {
      day: boundary.day,
      actingSlot: boundary.actingSlot,
      summary: endsTurn ? { unit: null, verb: "Ended turn", tile: null } : null,
    };
  });
}

/**
 * A live match's log with what this page saw each action do, where the
 * outline itself does not say: a turn's end says itself, and an action the
 * page never saw still says only who took it.
 */
export function withSeenActions(
  boundaries: readonly LogBoundary[],
  seen: ReadonlyMap<number, ActionSummary>,
): LogBoundary[] {
  if (seen.size === 0) return [...boundaries];
  return boundaries.map((boundary, index) => {
    const summary = boundary.summary ?? seen.get(index) ?? null;
    return summary === (boundary.summary ?? null) ? boundary : { ...boundary, summary };
  });
}

/** Every action taken on one day, in order. */
export function dayLines(boundaries: readonly LogBoundary[], day: number): LogLine[] {
  const lines: LogLine[] = [];
  for (let index = 1; index < boundaries.length; index += 1) {
    if (boundaries[index - 1]?.day !== day) continue;
    const boundary = boundaries[index]!;
    lines.push({
      index,
      number: lines.length + 1,
      day,
      actingSlot: boundary.actingSlot,
      summary: boundary.summary ?? null,
    });
  }
  return lines;
}

/** The days the outline holds actions on, first to last. */
export function logDays(boundaries: readonly LogBoundary[]): number[] {
  const days: number[] = [];
  for (let index = 1; index < boundaries.length; index += 1) {
    const day = boundaries[index - 1]!.day;
    if (days[days.length - 1] !== day) days.push(day);
  }
  return days;
}

/** Where each day begins, as boundary indexes: the scrubber's ticks. */
export function dayStarts(boundaries: readonly { day: number }[]): number[] {
  const starts: number[] = [];
  for (let index = 1; index < boundaries.length; index += 1) {
    if (boundaries[index]?.day !== boundaries[index - 1]?.day) starts.push(index);
  }
  return starts;
}
