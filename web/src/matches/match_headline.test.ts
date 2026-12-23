import { describe, expect, it } from "vitest";
import { matchHeadline, matchVerdict } from "./match_headline.ts";

describe("matchHeadline", () => {
  const won = [
    { slotIndex: 0, outcome: "loss" },
    { slotIndex: 1, outcome: "win" },
  ] as const;
  const drawn = [
    { slotIndex: 0, outcome: "draw" },
    { slotIndex: 1, outcome: "draw" },
  ] as const;

  it("tells a seat its own result, and anybody else that it is over", () => {
    expect(matchHeadline(won, 0)).toBe("You lost");
    expect(matchHeadline(won, 1)).toBe("You won");
    expect(matchHeadline(won, null)).toBe("Match over");
    expect(matchHeadline(drawn, 0)).toBe("A draw");
    expect(matchHeadline(drawn, null)).toBe("A draw");
  });
});

describe("matchVerdict", () => {
  const nameOf = (slot: number) => ["Ash", "Bo", "Cy", "Di"][slot]!;
  const seat = (slotIndex: number, outcome: "win" | "loss" | "draw", teamId?: string) => ({
    slotIndex,
    outcome,
    teamId,
  });

  it("names the winner to anybody without a seat, and shows it to the loser", () => {
    const seats = [seat(1, "win"), seat(0, "loss")];
    expect(matchVerdict(seats, null, nameOf)).toEqual({ title: "Bo wins", winnerSlot: 1 });
    expect(matchVerdict(seats, 0, nameOf)).toEqual({ title: "You lost", winnerSlot: 1 });
  });

  it("shows a seat that won its own army, and names a side to a watcher", () => {
    const seats = [
      seat(0, "win", "team-1"),
      seat(2, "win", "team-1"),
      seat(1, "loss", "team-2"),
      seat(3, "loss", "team-2"),
    ];
    expect(matchVerdict(seats, 2, nameOf)).toEqual({ title: "You won", winnerSlot: 2 });
    expect(matchVerdict(seats, null, nameOf).title).toBe("Team A wins");
  });

  it("has no winner in a draw", () => {
    const seats = [seat(0, "draw"), seat(1, "draw")];
    expect(matchVerdict(seats, null, nameOf)).toEqual({ title: "A draw", winnerSlot: null });
  });
});
