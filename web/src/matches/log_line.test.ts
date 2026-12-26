import { describe, expect, it } from "vitest";
import { isSaidByBoard, rowWords, summaryWords } from "#/matches/components/board_announcements.ts";
import { lineUnit, passesTurn, type LineReader, type LogLine, type UnitRef } from "./log_line.ts";

const nameOf = (owner: string) => ({ "0": "Ash", "1": "Misty" })[owner] ?? null;
/** A seat whose page knows the players' names, and one whose page knows none. */
const names: LineReader = { viewer: "seat", names: nameOf };
const noNames: LineReader = { viewer: "seat", names: () => null };
const tile = { x: 4, y: 6 };

describe("a log line as data", () => {
  it("knows a line that passes the turn by its kind, never by its words", () => {
    expect(passesTurn({ kind: "endedTurn" })).toBe(true);
    expect(passesTurn({ kind: "timedOut" })).toBe(true);
    expect(passesTurn({ kind: "resigned" })).toBe(false);
    expect(passesTurn({ kind: "moved", unit: "tank", tile })).toBe(false);
    // An archive's own action of the same name is not the turn passing.
    expect(passesTurn({ kind: "awbwAction", action: "Ended turn", unit: null, tile: null })).toBe(
      false,
    );
    expect(summaryWords({ kind: "endedTurn" }, null, noNames)).toBe("Ended the turn");
  });

  it("leaves a power to the board by its kind", () => {
    expect(isSaidByBoard({ kind: "usedPower", name: "Blizzard", level: "scop" }, true)).toBe(true);
    const archived = { kind: "awbwAction", action: "Used", unit: null, tile: null } as const;
    expect(isSaidByBoard(archived, true)).toBe(false);
  });

  it("says an army's line of the army, and a unit's of the unit, by kind", () => {
    expect(summaryWords({ kind: "built", unit: "tank", tile }, "Ash", noNames)).toBe(
      "Ash: Built Tank at 5, 7",
    );
    expect(summaryWords({ kind: "deleted", target: "apc", tile: null }, "Ash", noNames)).toBe(
      "Ash: Deleted APC",
    );
    // The same word from an archive's own action is said of the unit.
    expect(
      summaryWords({ kind: "awbwAction", action: "Built", unit: "tank", tile }, "Ash", noNames),
    ).toBe("Ash: Tank built at 5, 7");
    expect(summaryWords({ kind: "exploded", unit: "black-bomb", tile }, "Ash", noNames)).toBe(
      "Ash: Black Bomb exploded at 5, 7",
    );
  });

  it("names a unit's player as the line is said, by the names the page knows", () => {
    const on = (target: UnitRef, unit: "tank" | "apc" = "tank"): LogLine => ({
      kind: "attacked",
      unit,
      result: "damaged",
      target,
      tile,
    });
    const theirs: UnitRef = { isOwn: false, unit: "tank", owner: "1" };
    const watcher = (names: LineReader["names"]): LineReader => ({ viewer: "watcher", names });
    // Beside a unit of its kind, a seat hears another's by its player.
    expect(rowWords(on(theirs), names)).toBe("Hit Misty's Tank");
    expect(rowWords(on(theirs), watcher(nameOf))).toBe("Hit Misty's Tank");
    // A seat without the name hears the enemy's; somebody watching, the kind.
    expect(rowWords(on(theirs), noNames)).toBe("Hit enemy Tank");
    expect(
      rowWords(
        on(theirs),
        watcher(() => null),
      ),
    ).toBe("Hit Tank");
    // Between two armies, whose it is goes without saying.
    expect(rowWords(on(theirs), { ...names, isTwoArmies: true })).toBe("Hit Tank");
    expect(summaryWords(on(theirs), "Ash", names)).toBe("Ash: Tank attacked Misty's Tank at 5, 7");
    // Beside another kind, a seat hears it by its kind; somebody watching,
    // by its player still.
    expect(rowWords(on(theirs, "apc"), names)).toBe("Hit Tank");
    expect(rowWords(on(theirs, "apc"), watcher(nameOf))).toBe("Hit Misty's Tank");
    // Fire nobody saw fired names no player, even beside its kind.
    const struck: LogLine = { kind: "struck", victim: theirs, isDestroyed: false, tile };
    expect(rowWords(struck, names)).toBe("Hit Tank");
    expect(rowWords(struck, watcher(nameOf))).toBe("Hit Tank");
    // Nobody is named who was not left to be: one's own, and one not seen.
    expect(rowWords(on({ isOwn: true, unit: "tank", owner: null }), names)).toBe("Hit Tank");
    expect(rowWords(on({ isOwn: false, unit: null, owner: null }), names)).toBe("Hit a unit");
  });

  it("reads the unit that acted from the line, without its words", () => {
    expect(lineUnit({ kind: "moved", unit: "tank", tile })).toBe("tank");
    expect(lineUnit({ kind: "built", unit: "apc", tile })).toBe("apc");
    expect(lineUnit({ kind: "deleted", target: "apc", tile })).toBeNull();
    expect(lineUnit({ kind: "endedTurn" })).toBeNull();
  });

  it("says a power by its name, or by its level where it has none", () => {
    const power = (name: string | null, level: "cop" | "scop" | null): LogLine => ({
      kind: "usedPower",
      name,
      level,
    });
    expect(rowWords(power("Blizzard", "scop"), noNames)).toBe("Used Blizzard");
    expect(rowWords(power(null, "scop"), noNames)).toBe("Used a super power");
    expect(rowWords(power(null, "cop"), noNames)).toBe("Used a CO power");
    expect(rowWords(power(null, null), noNames)).toBe("Used a CO power");
  });

  it("says a unit hiding and coming out as a Sub or as anything else", () => {
    const row = (kind: "dived" | "hid" | "surfaced" | "unhid") =>
      rowWords({ kind, unit: "sub", tile }, noNames);
    expect([row("dived"), row("hid"), row("surfaced"), row("unhid")]).toEqual([
      "Dived",
      "Hid",
      "Surfaced",
      "Came out of hiding",
    ]);
    expect(summaryWords({ kind: "unhid", unit: "stealth", tile }, null, noNames)).toBe(
      "Stealth came out of hiding at 5, 7",
    );
  });
});
