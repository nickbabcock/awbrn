import { z } from "zod";
import { decodeCursor } from "#/utils/cursor.ts";
import { matchIdSchema } from "./match_id";
import type { MatchOutcome, MatchPhase, MatchHistorySeat, SeatResultReason } from "./schemas";

/** Finished matches are the only ones this record holds. */
export const COMPLETED_MATCH_PHASE: MatchPhase = "completed";

export const MATCH_HISTORY_PAGE_SIZE = 30;

const matchHistoryCursorSchema = z.object({
  completedAt: z.iso.datetime(),
  matchId: matchIdSchema,
});

export type MatchHistoryCursor = z.infer<typeof matchHistoryCursorSchema>;

export function encodeMatchHistoryCursor(cursor: MatchHistoryCursor): string {
  return JSON.stringify(cursor);
}

export function decodeMatchHistoryCursor(cursor: string | undefined): MatchHistoryCursor | null {
  return decodeCursor(cursor, matchHistoryCursorSchema);
}

/** Best outcome first, so a viewer who held several seats reads their best. */
const outcomeRank: Record<MatchOutcome, number> = {
  win: 0,
  draw: 1,
  loss: 2,
};

/**
 * The outcome to report for a viewer who held one or more seats.
 *
 * Null when no seat has a recorded result, which happens while a match ended
 * but its results were not written.
 */
export function viewerOutcome(seats: readonly MatchHistorySeat[]): MatchOutcome | null {
  let best: MatchOutcome | null = null;
  for (const seat of seats) {
    if (seat.outcome === null) continue;
    if (best === null || outcomeRank[seat.outcome] < outcomeRank[best]) {
      best = seat.outcome;
    }
  }
  return best;
}

/**
 * Why the seat ended where it did, in the game's own words.
 *
 * A win with no reason is the army that was still standing at the end.
 */
export function formatSeatResultReason(
  outcome: MatchOutcome | null,
  reason: SeatResultReason | null,
): string {
  if (reason === null) {
    return outcome === "win" ? "Last army standing" : "Result not recorded";
  }

  switch (reason) {
    case "rout":
      return "Army destroyed";
    case "hq-capture":
      return "HQ captured";
    case "lab-capture":
      return "Lab captured";
    case "capture-limit":
      return "Capture limit";
    case "day-limit":
      return "Day limit";
    case "resignation":
      return "Resigned";
    case "timeout":
      return "Timed out";
    case "agreement":
      return "Agreed draw";
  }
}

/** The seats the reported player did not hold, in slot order. */
export function opposingSeats(
  seats: readonly MatchHistorySeat[],
  playerSlotIndexes: readonly number[],
): MatchHistorySeat[] {
  const held = new Set(playerSlotIndexes);
  return seats.filter((seat) => !held.has(seat.slotIndex));
}

/**
 * How a match came out for the player it is listed for. A loss among more than
 * two armies is the place they finished (`2nd`).
 */
export function formatReportResult({
  isHotseat,
  outcome,
  placement,
  seatCount,
}: {
  isHotseat: boolean;
  outcome: MatchOutcome | null;
  placement: number | null;
  seatCount: number;
}): { label: string; isWin: boolean } {
  if (isHotseat) return { label: "Hotseat", isWin: false };
  if (outcome === "loss" && seatCount > 2 && placement !== null && placement > 1) {
    return { label: ordinal(placement), isWin: false };
  }
  const labels = { win: "Won", loss: "Lost", draw: "Draw" };
  return { label: outcome === null ? "No result" : labels[outcome], isWin: outcome === "win" };
}

/** `1st`, `2nd`, `11th`, `22nd`. */
export function ordinal(place: number): string {
  const tens = place % 100;
  if (tens >= 11 && tens <= 13) return `${place}th`;
  switch (place % 10) {
    case 1:
      return `${place}st`;
    case 2:
      return `${place}nd`;
    case 3:
      return `${place}rd`;
    default:
      return `${place}th`;
  }
}
