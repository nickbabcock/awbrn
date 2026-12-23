import type { LogLine } from "#/matches/log_line.ts";
import type { Terrain } from "#/wasm/awbrn_wasm.js";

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
  summary?: LogLine | null;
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

/** One action as the log lists it: a row of its day, or of its turn. */
export interface DayLine {
  /** The boundary the action reached, which is where reading it lands. */
  index: number;
  /** Its number within its day or turn, from 1. */
  number: number;
  day: number;
  actingSlot: number | null;
  summary: LogLine | null;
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
  /**
   * What the count is out of: the reading's one total, which the keys and
   * the scrubber show too. The log's own length by default.
   */
  total = Math.max(boundaries.length - 1, 0),
): string {
  const day = actionDay(boundaries, index);
  const slot = boundaries[index]?.actingSlot ?? null;
  const name = slot === null ? null : nameOf(slot);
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
      summary: endsTurn ? { kind: "endedTurn" } : null,
    };
  });
}

/**
 * A live match's log with what this page saw each action do, where the
 * outline itself does not say: a turn's end says itself, and an action the
 * page never saw still says only who took it. A seat that left on its own
 * turn passed it on too, but leaving is what it did.
 */
export function withSeenActions(
  boundaries: readonly LogBoundary[],
  seen: ReadonlyMap<number, LogLine>,
): LogBoundary[] {
  if (seen.size === 0) return [...boundaries];
  return boundaries.map((boundary, index) => {
    const line = seen.get(index) ?? null;
    const hasLeft = line?.kind === "resigned" || line?.kind === "timedOut";
    const summary = hasLeft ? line : (boundary.summary ?? line);
    return summary === (boundary.summary ?? null) ? boundary : { ...boundary, summary };
  });
}

/** Every action taken on one day, in order. */
export function dayLines(boundaries: readonly LogBoundary[], day: number): DayLine[] {
  const lines: DayLine[] = [];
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

/**
 * The turn action `index` is part of, every action of it in order. Given
 * `skipSlot`, that seat's own actions are passed over for every turn since its
 * last one: on your turn, what the others did meanwhile is what you look up.
 */
export function turnLines(
  boundaries: readonly LogBoundary[],
  index: number,
  skipSlot: number | null = null,
): DayLine[] {
  const slotAt = (at: number) => boundaries[at]?.actingSlot ?? null;
  let at = Math.min(index, boundaries.length - 1);
  while (at > 0 && skipSlot !== null && slotAt(at) === skipSlot) at -= 1;
  const slot = slotAt(at);
  if (at <= 0 || slot === null) return [];
  let from = at;
  const isListed = (of: number | null) => (skipSlot === null ? of === slot : of !== skipSlot);
  while (from > 1 && isListed(slotAt(from - 1))) from -= 1;
  let to = at;
  while (slotAt(to + 1) === slot) to += 1;
  return Array.from({ length: to - from + 1 }, (_, offset) => ({
    index: from + offset,
    number: offset + 1,
    day: boundaries[from + offset - 1]!.day,
    actingSlot: slotAt(from + offset),
    summary: boundaries[from + offset]!.summary ?? null,
  }));
}

/** The kinds one line can say many of; a kill, a loss or a power keeps its own. */
const RUN_KINDS: ReadonlySet<LogLine["kind"]> = new Set([
  "moved",
  "waited",
  "built",
  "captured",
  "loaded",
  "unloaded",
  "resupplied",
  "appeared",
  "vanished",
]);

function runKind({ actingSlot, summary }: DayLine): string | null {
  if (summary === null) return `${actingSlot} acted`;
  if (summary.kind === "captured" && summary.stage === "done") return null;
  // Hits fold where they are on the same kind of unit of the same army.
  const hit =
    summary.kind === "attacked" && summary.result === "damaged"
      ? summary.target
      : summary.kind === "struck" && !summary.isDestroyed
        ? summary.victim
        : null;
  if (hit) return `${actingSlot} ${summary.kind} ${hit.owner} ${hit.unit}`;
  return RUN_KINDS.has(summary.kind) ? `${actingSlot} ${summary.kind}` : null;
}

/**
 * The lines as the log lists them: like actions one after another as one row,
 * and a turn's end, which the turn under it shows, as none.
 */
export function logRuns(lines: readonly DayLine[]): DayLine[][] {
  const runs: DayLine[][] = [];
  for (const line of lines) {
    if (line.summary?.kind === "endedTurn") continue;
    const run = runs.at(-1);
    const kind = runKind(line);
    if (run && kind !== null && kind === runKind(run[0]!)) run.push(line);
    else runs.push([line]);
  }
  return runs;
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
