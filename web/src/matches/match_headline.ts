/** How one seat came out of a match. */
interface SeatOutcomeRow {
  slotIndex: number;
  outcome: "win" | "loss" | "draw";
}

/**
 * How a finished match ended, in the words that head it: to the seat reading
 * it, its own result; to somebody who held none, only that it is over.
 */
export function matchHeadline(
  seats: readonly SeatOutcomeRow[],
  viewerSlot: number | null | undefined,
): string {
  const viewer = seats.find((seat) => seat.slotIndex === viewerSlot);
  switch (viewer?.outcome) {
    case "win":
      return "You won";
    case "loss":
      return "You lost";
    case "draw":
      return "A draw";
    case undefined:
      return seats.some((seat) => seat.outcome === "win") ? "Match over" : "A draw";
  }
}
