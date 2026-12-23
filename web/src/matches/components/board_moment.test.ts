import { describe, expect, it } from "vitest";
import type { PlayerRosterSnapshot } from "#/wasm/awbrn_wasm.js";
import { freshMoment, momentWords } from "./board_moment.ts";

const roster = {
  matchId: 1,
  mapId: 1,
  day: 4,
  activePlayerId: 7,
  players: [
    { playerId: 7, displayFactionCode: "bm", displayFactionName: "Blue Moon", coKey: "sami" },
  ],
} as unknown as PlayerRosterSnapshot;
const turn = { kind: "turn", day: 4, playerId: 7, newDay: false, lastsMs: 600 } as const;
const nameOf = () => "Ash";

describe("a board moment's words", () => {
  it("names the seat whose turn begins only where the page asks for it", () => {
    const title = (names: "all" | "own" | "none", yourSeat: number | null) =>
      momentWords(turn, roster, { nameOf, names, yourSeat }).title;
    expect(title("all", null)).toBe("Ash");
    expect(title("all", 7)).toBe("Your turn");
    expect(title("own", 7)).toBe("Your turn");
    expect(title("own", 3)).toBeNull();
    expect(title("none", 7)).toBeNull();
  });

  it("says the day only as it begins", () => {
    expect(momentWords(turn, roster, { names: "none" }).day).toBeNull();
    const first = { ...turn, newDay: true };
    expect(momentWords(first, roster, { names: "none" }).day).toBe("Day 4");
  });

  it("calls a seat the page cannot name by its army", () => {
    const words = momentWords(turn, roster, { names: "all" });
    expect(words).toMatchObject({ title: "Blue Moon", factionCode: "bm" });
  });

  it("names the power that went up and its commander, and says it", () => {
    const power = { ...turn, kind: "superPower" } as const;
    expect(momentWords(power, roster, { nameOf, names: "none" })).toMatchObject({
      title: "Victory March",
      coKey: "sami",
      announcement: "Ash's Super CO Power, Victory March.",
    });
  });

  it("is news only to a board put up before it was marked", () => {
    expect(freshMoment({ count: 4 }, 3)).toBe(4);
    expect(freshMoment({ count: 3 }, 3)).toBeNull();
    expect(freshMoment(null, 0)).toBeNull();
  });
});
