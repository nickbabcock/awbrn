import { describe, expect, it } from "vitest";
import {
  cursorWords,
  playbackWords,
  refusalWords,
  replayMomentWords,
  scaleWords,
  turnBegan,
  turnPassedWords,
  turnWords,
} from "./board_announcements.ts";

describe("board announcements", () => {
  it("says whose turn it is", () => {
    expect(turnWords({ day: 2, name: "Ash", isViewer: false })).toBe("Ash's turn, day 2.");
    expect(turnWords({ day: 2, name: "Misty", isViewer: true })).toBe("Your turn, day 2.");
  });

  it("says the viewer's turn ended, and whose it is now", () => {
    const misty = { day: 1, name: "Misty", isViewer: true };
    const ash = { day: 1, name: "Ash", isViewer: false };
    expect(turnPassedWords(misty, ash)).toBe("Turn ended. Ash's turn, day 1.");
    expect(turnPassedWords(ash, { ...misty, day: 2 })).toBe(
      "Ash ended the turn. Your turn, day 2.",
    );
  });

  it("counts a new day for the same seat as a turn begun", () => {
    const from = { day: 3, activePlayerId: 1 };
    expect(turnBegan(from, { day: 3, activePlayerId: 2 })).toBe(true);
    // One army alone ends its turn and begins its next.
    expect(turnBegan(from, { day: 4, activePlayerId: 1 })).toBe(true);
    expect(turnBegan(from, { day: 3, activePlayerId: 1 })).toBe(false);
  });

  it("says why a move was refused, where the engine says", () => {
    expect(refusalWords({ x: 3, y: 4, reason: "cannotLoad" })).toBe(
      "Cannot move to 4, 5: the transport there has no room.",
    );
    expect(refusalWords({ x: 0, y: 0, reason: "occupiedByAlly" })).toBe(
      "Cannot move to 1, 1: a unit of your side is there.",
    );
  });

  it("says a replay moment as its log line does, and how far in", () => {
    const built = { unit: "infantry" as const, verb: "Built", tile: { x: 26, y: 5 } };
    const step = {
      index: 4,
      total: 1796,
      day: 1,
      summary: built,
      actor: "LaughingRock",
      turnHolder: null,
      isDaySaid: false,
      isPositionSaid: true,
    };
    expect(replayMomentWords(step)).toBe("Built Infantry at 27, 6. 4 of 1796.");
    expect(replayMomentWords({ ...step, summary: null, actor: "Ash" })).toBe(
      "Ash acted. 4 of 1796.",
    );
    // A focused scrubber says how far in itself.
    expect(replayMomentWords({ ...step, isPositionSaid: false })).toBe("Built Infantry at 27, 6.");
  });

  it("says the day after a jump, once, and the turn begun on the way", () => {
    const ends = { unit: null, verb: "Ends turn", tile: null };
    const jump = {
      index: 120,
      total: 1796,
      day: 5,
      summary: ends,
      actor: "Ash",
      turnHolder: null,
      isDaySaid: true,
      isPositionSaid: true,
    };
    expect(replayMomentWords(jump)).toBe("Ends turn. Day 5. 120 of 1796.");
    expect(replayMomentWords({ ...jump, turnHolder: "Misty" })).toBe(
      "Ends turn. Misty's turn, day 5. 120 of 1796.",
    );
    expect(replayMomentWords({ ...jump, index: 0, summary: null, actor: null })).toBe(
      "The start. Day 5. 0 of 1796.",
    );
  });

  it("says the tile under the cursor and the unit on it", () => {
    expect(cursorWords({ x: 3, y: 4, terrainName: "Plain" })).toBe("4, 5: Plain.");
    expect(
      cursorWords({
        x: 0,
        y: 24,
        terrainName: "City",
        terrainOwner: "Blue Moon",
        unit: { unit: "infantry", factionCode: "os", health: 10 },
      }),
    ).toBe("1, 25: Blue Moon City. Orange Star Infantry, 10 HP.");
  });

  it("says an archive playing, pausing and changing pace", () => {
    const paused = { playing: false, speed: 2 };
    expect(playbackWords(paused, { playing: true, speed: 2 })).toBe("Playing at 2×.");
    expect(playbackWords({ playing: true, speed: 2 }, paused)).toBe("Paused.");
    expect(playbackWords(paused, { playing: false, speed: 4 })).toBe("Speed 4×.");
    expect(playbackWords(paused, paused)).toBeNull();
  });

  it("says the zoom", () => {
    expect(scaleWords("2×")).toBe("Zoom 2×.");
  });
});
