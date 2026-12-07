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

describe("a board moment's words", () => {
  it("names the day and the seat whose turn begins", () => {
    const turn = { kind: "turn", day: 4, playerId: 7, stillMs: 600 } as const;
    expect(momentWords(turn, roster, () => "Ash")).toEqual({
      text: "Day 4 · Ash",
      factionCode: "bm",
      announcement: null,
    });
  });

  it("calls a seat the page cannot name by its army", () => {
    const turn = { kind: "turn", day: 1, playerId: 7, stillMs: 600 } as const;
    expect(momentWords(turn, roster).text).toBe("Day 1 · Blue Moon");
  });

  it("names the power that went up, and says it", () => {
    const power = { kind: "superPower", day: 4, playerId: 7, stillMs: 600 } as const;
    const words = momentWords(power, roster, () => "Ash");
    expect(words.text).toBe("Ash · Victory March");
    expect(words.announcement).toBe("Ash's Super CO Power, Victory March.");
  });

  it("is news only to a board put up before it was marked", () => {
    expect(freshMoment({ count: 4 }, 3)).toBe(4);
    expect(freshMoment({ count: 3 }, 3)).toBeNull();
    expect(freshMoment(null, 0)).toBeNull();
  });
});
