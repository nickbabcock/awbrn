import { teamLabel } from "./teams.ts";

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

/**
 * A finished match's result, at its largest: to a seat, its own; to anybody
 * else, who won. `winnerSlot` is the army it is told with: the viewer's own
 * when it won, else the best placed winner, or null when nobody won.
 */
export function matchVerdict(
  seats: readonly (SeatOutcomeRow & { teamId?: string | null })[],
  viewerSlot: number | null,
  nameOf: (slot: number) => string,
): { title: string; winnerSlot: number | null } {
  const winners = seats.filter((seat) => seat.outcome === "win");
  const winner = winners.find((seat) => seat.slotIndex === viewerSlot) ?? winners[0] ?? null;
  const title =
    winner === null || seats.some((seat) => seat.slotIndex === viewerSlot)
      ? matchHeadline(seats, viewerSlot)
      : winners.length === 1
        ? `${nameOf(winner.slotIndex)} wins`
        : `${teamLabel(winner.teamId) ?? nameOf(winner.slotIndex)} wins`;
  return { title, winnerSlot: winner?.slotIndex ?? null };
}
