import { getFactionById } from "#/factions.ts";
import type { ActionSummary } from "#/matches/components/turn_log.ts";
import {
  SEAT,
  seenActionSummary,
  type SeenAction,
  type Viewer,
} from "#/matches/components/transition_summary.ts";
import type {
  MatchReviewTileChange,
  Observation,
  PlayerId,
  WasmMatchReview,
} from "#/wasm/awbrn_server.js";

/**
 * What a seat's log says of the actions it was not on the page to see.
 *
 * A page that was open as an action landed said what it was; a page loaded
 * later is given only who acted. The host can say the rest: it replays the
 * action and reads the seat's own share of it, the projection the match sent
 * that seat as it happened, through the same words the page uses. Only that
 * share is read, so a line says nothing the seat was not shown. Somebody
 * holding no seat is answered from the board an open match shows everyone,
 * with each unit in a fight named by its army rather than as "your"; a
 * fogged match has no such board, and tells them nothing.
 */

/** The most actions one question may ask about: a busy day, and no more. */
export const MAX_SUMMARY_SPAN = 256;

/** One log line the host could say. */
export interface SeatSummaryLine {
  index: number;
  summary: ActionSummary;
}

/** The answer to one seat's question about a run of its log. */
export interface SeatSummaryAnswer {
  /** The run answered, which may be shorter than the one asked about. */
  first: number;
  last: number;
  /** The lines in the run that say something; the rest say who acted. */
  lines: SeatSummaryLine[];
}

/**
 * The name of the army each seat plays, by the owner a unit on the board
 * names: the seat's place in the roster.
 */
export function armyNames(
  seats: readonly { slotIndex: number; factionId: number }[],
): (owner: PlayerId) => string | null {
  return (owner) => {
    const seat = seats.find((candidate) => String(candidate.slotIndex) === owner);
    return seat === undefined ? null : (getFactionById(seat.factionId)?.displayName ?? null);
  };
}

/** The part of a match review the summaries are read from. */
export type SeatStepsSource = Pick<WasmMatchReview, "latestIndex" | "seatSteps">;

/**
 * Each seat's lines, and a watcher's, kept once said: the log only grows, so
 * a line said once stands for as long as the review it was read from.
 */
export class SeatSummaries {
  readonly review: SeatStepsSource;
  private readonly armyOf: (owner: PlayerId) => string | null;
  private readonly bySeat = new Map<number | null, Map<number, ActionSummary | null>>();

  /** `armyOf` names the army a unit's owner plays, for somebody watching. */
  constructor(review: SeatStepsSource, armyOf: (owner: PlayerId) => string | null = () => null) {
    this.review = review;
    this.armyOf = armyOf;
  }

  /**
   * The lines from `first` to `last` as `slot` was shown them, or as an open
   * match shows somebody holding no seat (`null`). The run is cut to the log
   * and to {@link MAX_SUMMARY_SPAN}; only the lines not already known are
   * replayed.
   */
  read(slot: number | null, first: number, last: number): SeatSummaryAnswer {
    const from = Math.max(first, 1);
    const to = Math.min(last, this.review.latestIndex(), from + MAX_SUMMARY_SPAN - 1);
    if (to < from) return { first: from, last: from - 1, lines: [] };

    let known = this.bySeat.get(slot);
    if (known === undefined) {
      known = new Map();
      this.bySeat.set(slot, known);
    }
    let missingFrom: number | null = null;
    let missingTo = from;
    for (let index = from; index <= to; index += 1) {
      if (known.has(index)) continue;
      missingFrom ??= index;
      missingTo = index;
    }
    if (missingFrom !== null) {
      const viewer: Viewer = slot === null ? { type: "watcher", armyOf: this.armyOf } : SEAT;
      const said = summarizeSteps(this.review, slot, missingFrom, missingTo, viewer);
      for (const [index, summary] of said) {
        known.set(index, summary);
      }
    }

    const lines: SeatSummaryLine[] = [];
    for (let index = from; index <= to; index += 1) {
      const summary = known.get(index);
      if (summary) lines.push({ index, summary });
    }
    return { first: from, last: to, lines };
  }
}

/**
 * Say each action of a run as `slot` was shown it, each measured against the
 * board the seat was shown just before it, as the live page measures it.
 * `slot` null is somebody holding no seat, said to as `viewer`.
 */
export function summarizeSteps(
  review: Pick<WasmMatchReview, "seatSteps">,
  slot: number | null,
  first: number,
  last: number,
  viewer: Viewer = SEAT,
): Map<number, ActionSummary | null> {
  const said = new Map<number, ActionSummary | null>();
  walkSeatSteps(review, slot, first, last, (index, action, pre) => {
    said.set(index, action === null ? null : seenActionSummary(action, pre, viewer));
  });
  return said;
}

/**
 * Each action of a run as `slot` was shown it, or, for `null`, as an open
 * match shows everyone, with the board shown just before it; null where it
 * was shown nothing of the action.
 *
 * The host hands the run over one step at a time, the board as the tiles
 * each action changed, so a run holds two boards here at most: the one
 * before the step, and the one after it.
 */
export function walkSeatSteps(
  review: Pick<WasmMatchReview, "seatSteps">,
  slot: number | null,
  first: number,
  last: number,
  visit: (index: number, action: SeenAction | null, pre: Observation | null) => void,
): void {
  let shown: Observation["board"] | null = null;
  let pre: Observation | null = null;
  review.seatSteps(slot, first, last, (step) => {
    switch (step.type) {
      case "before":
        shown = step.observation.board;
        pre = step.observation;
        return;
      case "unseen":
        visit(step.index, null, pre);
        pre = null;
        return;
      case "action": {
        if (shown === null) throw new Error("a seat's run opens on its board");
        shown = withChangedTiles(shown, step.changedTiles);
        const post: Observation = { ...step.post, board: shown };
        visit(step.index, { post, events: step.events }, pre);
        pre = post;
      }
    }
  });
}

/** A board with some of its tiles replaced, sharing the rows it left alone. */
function withChangedTiles(
  board: Observation["board"],
  changes: readonly MatchReviewTileChange[],
): Observation["board"] {
  if (changes.length === 0) return board;
  const tiles = [...board.tiles];
  const copied = new Set<number>();
  for (const { x, y, tile } of changes) {
    if (!copied.has(y)) {
      tiles[y] = [...tiles[y]!];
      copied.add(y);
    }
    tiles[y]![x] = tile;
  }
  return { ...board, tiles };
}

/** A line the page said of an action, and whether it had the board before. */
export interface SeenLine {
  summary: ActionSummary;
  isMeasured: boolean;
}

/**
 * The words for each action, from what the page saw and what the host told
 * it. What the page saw comes first, unless it read the action back without
 * the board before it, which the host always has.
 */
export function logLines(
  seen: ReadonlyMap<number, SeenLine>,
  told: ReadonlyMap<number, ActionSummary>,
): Map<number, ActionSummary> {
  const lines = new Map(told);
  for (const [index, line] of seen) {
    if (line.isMeasured || !lines.has(index)) lines.set(index, line.summary);
  }
  return lines;
}
