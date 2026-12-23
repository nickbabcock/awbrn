import { describe, expect, it } from "vitest";
import { matchHeadline } from "./match_headline.ts";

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
