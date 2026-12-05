import { describe, expect, it } from "vitest";
import {
  backToLiveWords,
  cursorWords,
  isSaidByBoard,
  letGoWords,
  passesTurn,
  playbackWords,
  refusalWords,
  replayMomentWords,
  rowWords,
  scaleWords,
  seenActionWords,
  readerName,
  selectionWords,
  summaryWords,
  touchAimWords,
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
    expect(turnPassedWords(misty, ash)).toBe("Ended the turn. Ash's turn, day 1.");
    expect(turnPassedWords(ash, { ...misty, day: 2 })).toBe(
      "Ash: Ended the turn. Your turn, day 2.",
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
    expect(replayMomentWords(step)).toBe("LaughingRock: Built Infantry at 27, 6. 4 of 1796.");
    expect(replayMomentWords({ ...step, summary: null, actor: "Ash" })).toBe(
      "Ash acted. 4 of 1796.",
    );
    // A focused scrubber says how far in itself.
    expect(replayMomentWords({ ...step, isPositionSaid: false })).toBe(
      "LaughingRock: Built Infantry at 27, 6.",
    );
  });

  it("says every step read back as it was said live: another's named, the seat's own bare", () => {
    const step = {
      index: 7,
      total: 40,
      day: 2,
      actor: "Misty",
      turnHolder: null,
      isDaySaid: false,
      isPositionSaid: false,
    };
    const sighted = { unit: "tank" as const, verb: "Came into sight", tile: { x: 10, y: 9 } };
    expect(replayMomentWords({ ...step, summary: sighted })).toBe(
      "Misty: Tank came into sight at 11, 10.",
    );
    const moved = { unit: "infantry" as const, verb: "Moved", tile: { x: 3, y: 4 } };
    expect(replayMomentWords({ ...step, summary: moved })).toBe("Misty: Infantry moved to 4, 5.");
    const fired = {
      unit: "recon" as const,
      verb: "Attacked",
      object: "your Recon",
      tile: { x: 4, y: 9 },
    };
    expect(replayMomentWords({ ...step, summary: fired })).toBe(
      "Misty: Recon attacked your Recon at 5, 10.",
    );
    // The same lines as the live ones and the log's rows.
    expect(replayMomentWords({ ...step, summary: fired })).toBe(
      `${seenActionWords(fired, "Misty")}`,
    );
    expect(replayMomentWords({ ...step, summary: moved, actor: null })).toBe(
      "Infantry moved to 4, 5.",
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
    expect(replayMomentWords(jump)).toBe("Ash: Ended the turn. Day 5. 120 of 1796.");
    expect(replayMomentWords({ ...jump, turnHolder: { name: "Misty", isViewer: false } })).toBe(
      "Ash: Ended the turn. Misty's turn, day 5. 120 of 1796.",
    );
    // Read back on a seat, its own turn is its own.
    expect(replayMomentWords({ ...jump, turnHolder: { name: "Misty", isViewer: true } })).toBe(
      "Ash: Ended the turn. Your turn, day 5. 120 of 1796.",
    );
    expect(replayMomentWords({ ...jump, index: 0, summary: null, actor: null })).toBe(
      "The start. Day 5. 0 of 1796.",
    );
  });

  it("says a unit picked up, with the reach the board draws for it", () => {
    const recon = {
      unit: "recon" as const,
      movement: 8,
      moved: false,
      rangeMinimum: 1,
      rangeMaximum: 1,
      commanded: true,
    };
    expect(selectionWords(recon)).toBe("Recon selected: move 8, range 1.");
    expect(
      selectionWords({
        ...recon,
        unit: "artillery",
        movement: 5,
        rangeMinimum: 2,
        rangeMaximum: 3,
      }),
    ).toBe("Artillery selected: move 5, range 2 to 3.");
    expect(
      selectionWords({
        ...recon,
        unit: "apc",
        movement: 6,
        rangeMinimum: undefined,
        rangeMaximum: undefined,
      }),
    ).toBe("APC selected: move 6.");
    // A unit only read is not said to be selected, and is named by its owner.
    const read = { ...recon, unit: "infantry" as const, movement: 3, commanded: false };
    expect(selectionWords(read, "Blue Moon")).toBe("Blue Moon Infantry: move 3, range 1.");
    expect(selectionWords({ ...read, moved: true }, "Your")).toBe(
      "Your Infantry: already moved, range 1.",
    );
  });

  it("names a unit by whose it is to whoever reads it", () => {
    const os = { factionCode: "os", commanded: false, playerId: 0 };
    const bm = { factionCode: "bm", commanded: false, playerId: 1 };
    // A seat on its turn: its unit in hand is selected, the enemy's is read.
    expect(readerName({ ...os, commanded: true }, 0)).toBeNull();
    expect(readerName(bm, 0)).toBe("Blue Moon");
    // A seat off its turn reads its own units as its own, and the mover's by army.
    expect(readerName(os, 0)).toBe("Your");
    expect(readerName(bm, 0)).toBe("Blue Moon");
    // Whose a unit is goes by its seat: another seat shown in the viewer's
    // colors is still named by its army.
    expect(readerName({ ...bm, factionCode: "os" }, 0)).toBe("Orange Star");
    // A watcher holds no seat; nor does a hotseat, whose "your" names none.
    expect(readerName(os, null)).toBe("Orange Star");
    expect(readerName(bm, null)).toBe("Blue Moon");
    expect(letGoWords(false, { unit: "infantry", army: readerName(os, 0) })).toBe(
      "Your Infantry let go.",
    );
  });

  it("says a move a hidden unit stopped short, in the line and the row", () => {
    const stopped = { unit: "tank", verb: "Stopped", tile: { x: 5, y: 9 } } as const;
    expect(seenActionWords(stopped, null)).toBe("Tank was stopped at 6, 10 by a hidden unit.");
    expect(rowWords(stopped)).toBe("Stopped by a hidden unit");
  });

  it("says a step back: the orders closed, then the unit let go", () => {
    expect(letGoWords(true, null)).toBe("Orders closed.");
    expect(letGoWords(false, { unit: "recon", army: null })).toBe("Recon let go.");
    expect(letGoWords(false, { unit: "infantry", army: "Blue Moon" })).toBe(
      "Blue Moon Infantry let go.",
    );
    expect(letGoWords(true, { unit: "recon", army: null })).toBe("Orders closed. Recon let go.");
  });

  it("knows the steps that pass the turn", () => {
    expect(passesTurn("Ended turn")).toBe(true);
    expect(passesTurn("Ran out of time")).toBe(true);
    expect(passesTurn("Built")).toBe(false);
    expect(passesTurn("Moved")).toBe(false);
  });

  it("tells a finger that a second tap on its target fires", () => {
    expect(touchAimWords("16, 14: Plain. Blue Moon MD Tank, 10 HP.")).toBe(
      "16, 14: Plain. Blue Moon MD Tank, 10 HP. Tap again to fire.",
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
    type Side = ReturnType<typeof side> & { ownerName?: string };
    const attack = (attacker: Side, defender: Side) => ({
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
    // The seat's own unit is the bare subject of what it did. Alike, the
    // other side is told apart by its player, or as the enemy's without one.
    expect(
      seenActionWords(
        fired,
        null,
        attack(side("tank", true, 10, 9), { ...side("tank", false, 10, 4), ownerName: "Misty" }),
      ),
    ).toBe(
      "Tank attacked Misty's Tank at 14, 12: dealt 6, took 1. Misty's Tank at 4 HP, your Tank at 9 HP.",
    );
    expect(
      seenActionWords(fired, null, attack(side("tank", true, 10, 9), side("tank", false, 10, 4))),
    ).toBe(
      "Tank attacked enemy Tank at 14, 12: dealt 6, took 1. Enemy Tank at 4 HP, your Tank at 9 HP.",
    );
    // Fired on, the seat hears what its unit took, and what it dealt back.
    expect(
      seenActionWords(
        { unit: "recon", verb: "Attacked", object: "your Recon", tile: { x: 4, y: 9 } },
        "Misty",
        {
          type: "attack",
          tile: { x: 4, y: 9 },
          attacker: { ...side("recon", false, 10, 9), ownerName: "Misty" },
          defender: side("recon", true, 10, 10),
        },
      ),
    ).toBe(
      "Misty: Recon attacked your Recon at 5, 10. Yours took no damage and dealt 1. Your Recon at 10 HP, Misty's Recon at 9 HP.",
    );
    expect(
      seenActionWords(fired, "Ash", attack(side("tank", false, 10, 9), side("tank", true, 10, 4))),
    ).toBe(
      "Ash: Tank attacked your Tank at 14, 12. Yours took 6 and dealt 1. Your Tank at 4 HP, enemy Tank at 9 HP.",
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
    // Somebody watching holds no unit: the target is named by its player, the
    // attacker being the one the line is said of, and two alike are told
    // apart that way too.
    const owned = (one: ReturnType<typeof side>, name: string) => ({ ...one, ownerName: name });
    expect(
      seenActionWords({ unit: "infantry", verb: "Attacked", tile: { x: 8, y: 7 } }, "Ash", {
        type: "attack",
        tile: { x: 8, y: 7 },
        attacker: owned(side("infantry", false, 10, 10), "Ash"),
        defender: {
          kind: "mech",
          isOwn: false,
          ownerName: "Misty",
          before: 10,
          after: 6,
          isDestroyed: false,
        },
      }),
    ).toBe("Ash: Infantry attacked Misty's Mech at 9, 8: dealt 4. Misty's Mech at 6 HP.");
    expect(
      seenActionWords(
        fired,
        "Ash",
        attack(
          owned(side("tank", false, 10, 9), "Ash"),
          owned(side("tank", false, 10, 4), "Misty"),
        ),
      ),
    ).toBe(
      "Ash: Tank attacked Misty's Tank at 14, 12: dealt 6, took 1. Misty's Tank at 4 HP, Ash's Tank at 9 HP.",
    );
    // Health the seat was not shown is not guessed at.
    expect(
      seenActionWords(
        fired,
        "Ash",
        attack(side("tank", false, null, null), side("infantry", true, 10, 4)),
      ),
    ).toBe("Ash: Tank attacked your Infantry at 14, 12. Yours took 6. Your Infantry at 4 HP.");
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
      "Ash: Recon attacked your Infantry at 14, 12. Yours took 1 and dealt 1. Your Infantry at 9 HP, Recon destroyed.",
    );
    expect(
      seenActionWords(fired, null, attack(side("tank", true, 10, 10), side("tank", false, 10, 10))),
    ).toBe("Tank attacked enemy Tank at 14, 12: no damage. Enemy Tank at 10 HP.");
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
      "Misty: Recon attacked your Infantry at 8, 7. Yours took 5. Your Infantry destroyed.",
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
    expect(say({ unit: "tank", verb: "Built", tile }, "Misty")).toBe("Misty: Built Tank at 14, 19");
    expect(say({ unit: "tank", verb: "Built", tile })).toBe("Built Tank at 14, 19");
    expect(say({ unit: null, verb: "Ended turn", tile: null }, "Misty")).toBe(
      "Misty: Ended the turn",
    );
    expect(say({ unit: null, verb: "Used", object: "Forced March", tile: null })).toBe(
      "Used Forced March",
    );
    // A unit nobody named: an archive's says the act alone; a live one, that a unit did it.
    expect(say({ unit: null, verb: "Moved", tile })).toBe("Moved to 14, 19");
    expect(say({ unit: null, verb: "Moved", tile }, "Misty")).toBe("Misty: A unit moved to 14, 19");
  });

  it("says the way back to the live match, and whose turn it is there", () => {
    expect(backToLiveWords({ day: 4, name: "Misty", isViewer: false })).toBe(
      "Back to live. Misty's turn, day 4.",
    );
    expect(backToLiveWords({ day: 4, name: "Ash", isViewer: true })).toBe(
      "Back to live. Your turn, day 4.",
    );
    expect(backToLiveWords(null)).toBe("Back to live.");
  });

  it("leaves a power to the board's moment only while the board plays it", () => {
    const power = { unit: null, verb: "Used", object: "a CO power", tile: null } as const;
    const wait = { unit: "infantry", verb: "Waited", tile: { x: 2, y: 6 } } as const;
    expect(isSaidByBoard(power, true)).toBe(true);
    // Under review the board holds the action, and says nothing of it.
    expect(isSaidByBoard(power, false)).toBe(false);
    expect(isSaidByBoard(wait, true)).toBe(false);
  });
});
