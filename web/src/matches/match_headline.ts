import type { ArmyView } from "#/matches/components/Armies.tsx";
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
 * A finished match's result: to a seat its own, else who won. `winnerSlot` is the army it is
 * told with, or null when nobody won.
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

/** What heads an army's side: your own turn, or how the match ended. */
export function sayFor(
  view: ArmyView,
  match: {
    isHotseat: boolean;
    isOver: boolean;
    /** Whether the match waits on the viewer. */
    isOwed: boolean;
    /** The army on the near side, which says a result nobody won. */
    near: ArmyView | null;
    result: string | null;
    winners: readonly number[];
  },
): string | null {
  const { isHotseat, isOver, isOwed, near, result, winners } = match;
  if (isOver) {
    if (winners.includes(view.army.entry.playerId)) {
      return view.isViewer && !isHotseat ? "You won" : "Won";
    }
    return winners.length === 0 && view === near ? result : null;
  }
  return isOwed && !isHotseat && view.isViewer && view.army.isActive ? "Your turn" : null;
}
