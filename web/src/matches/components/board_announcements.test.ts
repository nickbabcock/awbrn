import { describe, expect, it } from "vitest";
import {
  cursorWords,
  playbackWords,
  refusalWords,
  replayMomentWords,
  rowWords,
  scaleWords,
  seenActionWords,
  summaryWords,
  turnBegan,
  turnPassedWords,
  turnWords,
} from "./board_announcements.ts";
import type { ActionSummary } from "./turn_log.ts";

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
    expect(refusalWords({ x: 5, y: 5, reason: "outOfRange" })).toBe(
      "Cannot move to 6, 6: it is out of reach.",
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
    expect(replayMomentWords(step)).toBe("LaughingRock built Infantry at 27, 6. 4 of 1796.");
    expect(replayMomentWords({ ...step, summary: null, actor: "Ash" })).toBe(
      "Ash acted. 4 of 1796.",
    );
    // A focused scrubber says how far in itself.
    expect(replayMomentWords({ ...step, isPositionSaid: false })).toBe(
      "LaughingRock built Infantry at 27, 6.",
    );
  });

  it("says the day after a jump, once, and the turn begun on the way", () => {
    const ends = { unit: null, verb: "Ended turn", tile: null };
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
    expect(replayMomentWords(jump)).toBe("Ash ended the turn. Day 5. 120 of 1796.");
    expect(replayMomentWords({ ...jump, turnHolder: "Misty" })).toBe(
      "Ash ended the turn. Misty's turn, day 5. 120 of 1796.",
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

  it("says what an attack dealt and took, and what is left of each side", () => {
    const fired = { unit: "tank" as const, verb: "Attacked", tile: { x: 13, y: 11 } };
    const side = (
      kind: "tank" | "infantry" | "recon",
      isOwn: boolean,
      before: number | null,
      after: number | null,
      isDestroyed = false,
    ) => ({ kind, isOwn, before, after, isDestroyed });
    const attack = (attacker: ReturnType<typeof side>, defender: ReturnType<typeof side>) => ({
      type: "attack" as const,
      tile: { x: 13, y: 11 },
      attacker,
      defender,
    });
    expect(
      seenActionWords(
        fired,
        null,
        attack(side("tank", true, 10, 9), side("infantry", false, 10, 4)),
      ),
    ).toBe(
      "Tank attacked Infantry at 14, 12: dealt 6, took 1. Infantry at 4 HP, your Tank at 9 HP.",
    );
    expect(
      seenActionWords(
        fired,
        null,
        attack(side("tank", true, 10, 10), side("infantry", false, 6, 0, true)),
      ),
    ).toBe("Tank attacked Infantry at 14, 12: dealt 6. Infantry destroyed.");
    // Alike, the two are told apart by whose they are.
    expect(
      seenActionWords(fired, null, attack(side("tank", true, 10, 9), side("tank", false, 10, 4))),
    ).toBe("Your Tank attacked Tank at 14, 12: dealt 6, took 1. Tank at 4 HP, your Tank at 9 HP.");
    expect(
      seenActionWords(fired, "Ash", attack(side("tank", false, 10, 9), side("tank", true, 10, 4))),
    ).toBe(
      "Ash: Tank attacked your Tank at 14, 12: dealt 6, took 1. Your Tank at 4 HP, Tank at 9 HP.",
    );
    // Somebody else's fight, as a spectator sees it.
    expect(
      seenActionWords(
        fired,
        "Ash",
        attack(side("tank", false, 10, 9), side("infantry", false, 10, 4)),
      ),
    ).toBe(
      "Ash: Tank attacked Infantry at 14, 12: dealt 6, took 1. Infantry at 4 HP, Tank at 9 HP.",
    );
    expect(
      seenActionWords(fired, "Ash", attack(side("tank", false, 10, 9), side("tank", false, 10, 4))),
    ).toBe(
      "Ash: Tank attacked Tank at 14, 12: dealt 6, took 1. The target at 4 HP, the attacker at 9 HP.",
    );
    // Somebody watching holds no unit: each side is named by its army, and
    // two alike are told apart that way too.
    const army = (one: ReturnType<typeof side>, name: string) => ({ ...one, army: name });
    expect(
      seenActionWords({ unit: "infantry", verb: "Attacked", tile: { x: 8, y: 7 } }, "Ash", {
        type: "attack",
        tile: { x: 8, y: 7 },
        attacker: army(side("infantry", false, 10, 10), "Orange Star"),
        defender: {
          kind: "mech",
          isOwn: false,
          army: "Blue Moon",
          before: 10,
          after: 6,
          isDestroyed: false,
        },
      }),
    ).toBe(
      "Ash: Orange Star Infantry attacked Blue Moon Mech at 9, 8: dealt 4. Blue Moon Mech at 6 HP.",
    );
    expect(
      seenActionWords(
        fired,
        "Ash",
        attack(
          army(side("tank", false, 10, 9), "Orange Star"),
          army(side("tank", false, 10, 4), "Blue Moon"),
        ),
      ),
    ).toBe(
      "Ash: Orange Star Tank attacked Blue Moon Tank at 14, 12: dealt 6, took 1. Blue Moon Tank at 4 HP, Orange Star Tank at 9 HP.",
    );
    // Health the seat was not shown is not guessed at.
    expect(
      seenActionWords(
        fired,
        "Ash",
        attack(side("tank", false, null, null), side("infantry", true, 10, 4)),
      ),
    ).toBe("Ash: Tank attacked your Infantry at 14, 12: dealt 6. Your Infantry at 4 HP.");
    // The reply can take the attacker; a shot that cost nobody anything says so.
    expect(
      seenActionWords(
        fired,
        null,
        attack(side("infantry", true, 2, 0, true), side("tank", false, 10, 10)),
      ),
    ).toBe(
      "Infantry attacked Tank at 14, 12: no damage, took 2. Tank at 10 HP, your Infantry destroyed.",
    );
    expect(
      seenActionWords(
        fired,
        "Ash",
        attack(side("recon", false, 1, 0, true), side("infantry", true, 10, 9)),
      ),
    ).toBe(
      "Ash: Recon attacked your Infantry at 14, 12: dealt 1, took 1. Your Infantry at 9 HP, Recon destroyed.",
    );
    expect(
      seenActionWords(fired, null, attack(side("tank", true, 10, 10), side("tank", false, 10, 10))),
    ).toBe("Your Tank attacked Tank at 14, 12: no damage. Tank at 10 HP.");
  });

  it("says a capture as it goes, and once it is done", () => {
    const capturing = {
      unit: "infantry" as const,
      verb: "Began capturing",
      object: "City",
      tile: { x: 2, y: 0 },
    };
    const capture = (left: number | null) => ({
      type: "capture" as const,
      tile: { x: 2, y: 0 },
      terrain: "city" as const,
      left,
      isFirst: left === 10,
    });
    expect(seenActionWords(capturing, null, capture(10))).toBe(
      "Infantry began capturing City at 3, 1: 10 left.",
    );
    expect(seenActionWords({ ...capturing, verb: "Kept capturing" }, "Ash", capture(2))).toBe(
      "Ash: Infantry kept capturing City at 3, 1: 2 left.",
    );
    const captured = { ...capturing, verb: "Captured" };
    expect(seenActionWords(captured, "Ash", capture(null))).toBe(
      "Ash: Infantry captured City at 3, 1.",
    );
  });

  it("says the kill the seat lost, with the attacker and what it destroyed", () => {
    const destroyed = {
      unit: "recon" as const,
      verb: "Destroyed",
      object: "your Infantry",
      tile: { x: 7, y: 6 },
    };
    const outcome = {
      type: "attack" as const,
      tile: { x: 7, y: 6 },
      attacker: { kind: "recon" as const, isOwn: false, before: 10, after: 10, isDestroyed: false },
      defender: { kind: "infantry" as const, isOwn: true, before: 5, after: 0, isDestroyed: true },
    };
    expect(seenActionWords(destroyed, "Misty", outcome)).toBe(
      "Misty: Recon attacked your Infantry at 8, 7: dealt 5. Your Infantry destroyed.",
    );
    // Without the board before, the log line still names both.
    expect(seenActionWords(destroyed, "Misty")).toBe(
      "Misty: Recon destroyed your Infantry at 8, 7.",
    );
    expect(rowWords(destroyed)).toBe("Destroyed your Infantry");
  });

  it("says fire from out of sight by what it hit, never by what fired", () => {
    const tile = { x: 13, y: 10 };
    const side = (after: number, isDestroyed = false) => ({
      kind: "apc" as const,
      isOwn: true,
      before: null,
      after,
      isDestroyed,
    });
    const hit = { unit: null, verb: "Hit", subject: "your APC", tile };
    expect(seenActionWords(hit, "Ash", { type: "hit", tile, unit: side(3) })).toBe(
      "Ash: Your APC was hit at 14, 11: 3 HP left.",
    );
    const lost = { ...hit, verb: "Destroyed" };
    expect(seenActionWords(lost, "Ash", { type: "hit", tile, unit: side(0, true) })).toBe(
      "Ash: Your APC was destroyed at 14, 11.",
    );
    expect(rowWords(hit)).toBe("Hit your APC");
    expect(rowWords(lost)).toBe("Destroyed your APC");
    expect(summaryWords(lost, "Ash")).toBe("Ash: Your APC was destroyed at 14, 11");
  });

  it("says an unload by the transport, or with no subject when it is not known", () => {
    const at = { x: 10, y: 3 };
    const named = { unit: "apc" as const, verb: "Unloaded", object: "Infantry", tile: at };
    expect(seenActionWords(named, "Ash")).toBe("Ash: APC unloaded Infantry at 11, 4.");
    expect(seenActionWords({ ...named, unit: null }, null)).toBe("Unloaded Infantry at 11, 4.");
    expect(rowWords({ ...named, unit: null })).toBe("Unloaded Infantry");
  });

  it("names the seat's own unit in an attack read back without the board before", () => {
    const fired = { unit: "tank" as const, verb: "Destroyed", object: "your unit", tile: null };
    const outcome = {
      type: "attack" as const,
      tile: null,
      attacker: { kind: "tank" as const, isOwn: false, before: null, after: 9, isDestroyed: false },
      defender: { kind: null, isOwn: true, before: null, after: 0, isDestroyed: true },
    };
    expect(seenActionWords(fired, "Ash", outcome)).toBe(
      "Ash: Tank attacked your unit. Your unit destroyed, Tank at 9 HP.",
    );
  });

  it("says every action subject first, in the past tense", () => {
    const say = (summary: ActionSummary, actor: string | null = null) =>
      summaryWords(summary, actor);
    const tile = { x: 13, y: 18 };
    expect(say({ unit: "infantry", verb: "Waited", tile })).toBe("Infantry waited at 14, 19");
    expect(say({ unit: "recon", verb: "Moved", tile })).toBe("Recon moved to 14, 19");
    expect(say({ unit: "infantry", verb: "Captured", object: "Base", tile }, "Misty")).toBe(
      "Misty: Infantry captured Base at 14, 19",
    );
    expect(say({ unit: "apc", verb: "Unloaded", object: "Mech", tile })).toBe(
      "APC unloaded Mech at 14, 19",
    );
    expect(say({ unit: "tank", verb: "Lost to", object: "your Anti-Air", tile }, "Ash")).toBe(
      "Ash: Tank lost to your Anti-Air at 14, 19",
    );
    // An army's own acts name the army, and what it made.
    expect(say({ unit: "tank", verb: "Built", tile }, "Misty")).toBe("Misty built Tank at 14, 19");
    expect(say({ unit: "tank", verb: "Built", tile })).toBe("Built Tank at 14, 19");
    expect(say({ unit: null, verb: "Ended turn", tile: null }, "Misty")).toBe(
      "Misty ended the turn",
    );
    expect(say({ unit: null, verb: "Used", object: "Forced March", tile: null })).toBe(
      "Used Forced March",
    );
    // A unit nobody named: an archive's says the act alone; a live one, that a unit did it.
    expect(say({ unit: null, verb: "Moved", tile })).toBe("Moved to 14, 19");
    expect(say({ unit: null, verb: "Moved", tile }, "Misty")).toBe("Misty: A unit moved to 14, 19");
  });
});
