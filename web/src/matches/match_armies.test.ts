import { describe, expect, it } from "vitest";
import {
  buildArmies,
  callName,
  callNameOf,
  holdsSeveralSeats,
  ownerNames,
  yourSeat,
} from "#/matches/match_armies.ts";
import type { MatchParticipantSnapshot } from "#/matches/schemas.ts";

function seat(slotIndex: number, userId: string | null, userName: string, factionId: number) {
  return { slotIndex, userId, userName, factionId, coId: 1 } as unknown as MatchParticipantSnapshot;
}

describe("what an army is called", () => {
  it("calls each army by its player when every player holds one seat", () => {
    const armies = buildArmies([seat(0, "a", "Ash", 1), seat(1, "m", "Misty", 2)], null);
    expect(armies.map((army) => callName(army, armies))).toEqual(["Ash", "Misty"]);
    expect(callNameOf(armies, 1)).toBe("Misty");
    expect(callNameOf(armies, 5)).toBeNull();
    expect(holdsSeveralSeats("a", armies)).toBe(false);
  });

  it("names the owner a log line leaves, by the seat its player id spells", () => {
    const armies = buildArmies([seat(0, "a", "Ash", 1), seat(1, "m", "Misty", 2)], null);
    const names = ownerNames(armies);
    expect(names("1")).toBe("Misty");
    expect(names("0")).toBe("Ash");
    expect(names("5")).toBeNull();
  });

  // In hotseat one player holds both seats, and their name tells neither apart.
  it("calls each army by its own name when one player holds several seats", () => {
    const armies = buildArmies([seat(0, "a", "Ash", 1), seat(1, "a", "Ash", 2)], null);
    expect(holdsSeveralSeats("a", armies)).toBe(true);
    expect(armies.map((army) => callName(army, armies))).toEqual(
      armies.map((army) => army.entry.displayFactionName),
    );
    expect(callNameOf(armies, 0)).not.toBe(callNameOf(armies, 1));
  });

  it("says whose units are the viewer's own, for a seat but not a watcher or a hotseat", () => {
    const armies = buildArmies([seat(0, "a", "Ash", 1), seat(1, "m", "Misty", 2)], null);
    const [ash, misty] = armies;
    expect(yourSeat(misty, armies)).toBe(misty!.entry.playerId);
    expect(yourSeat(misty, armies)).not.toBe(ash!.entry.playerId);
    expect(yourSeat(undefined, armies)).toBeNull();
    const hotseat = buildArmies([seat(0, "a", "Ash", 1), seat(1, "a", "Ash", 2)], null);
    expect(yourSeat(hotseat[0], hotseat)).toBeNull();
  });
});
