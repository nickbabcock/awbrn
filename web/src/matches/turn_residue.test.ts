import { describe, expect, it } from "vitest";
import {
  describeTurnResidue,
  endTurnAnswer,
  isEndTurnAskSettled,
  readinessOfTurn,
} from "./turn_residue";

const idle = (count: number) =>
  Array.from({ length: count }, (_, x) => ({ unit: "tank" as const, x, y: 0 }));

describe("describeTurnResidue", () => {
  it("keeps unknown readiness separate from an empty turn", () => {
    expect(describeTurnResidue({ idle: idle(0), freeSites: 0 }, false)).toBeNull();
    expect(describeTurnResidue(undefined, false)).toBeUndefined();
  });

  it("counts one of a thing in the singular", () => {
    expect(describeTurnResidue({ idle: idle(1), freeSites: 0 }, false)).toBe(
      "1 unit has not moved. Ending the turn cannot be undone.",
    );
    expect(describeTurnResidue({ idle: idle(0), freeSites: 1 }, false)).toBe(
      "1 base can still build. Ending the turn cannot be undone.",
    );
  });

  it("names everything the turn would leave behind", () => {
    expect(describeTurnResidue({ idle: idle(3), freeSites: 2 }, true)).toBe(
      "3 units have not moved, 2 bases can still build and your CO power is ready. " +
        "Ending the turn cannot be undone.",
    );
  });

  it("asks about a charged power on its own", () => {
    expect(describeTurnResidue({ idle: idle(0), freeSites: 0 }, true)).toBe(
      "Your CO power is ready. Ending the turn cannot be undone.",
    );
  });
});

describe("readinessOfTurn", () => {
  const drawn = (action: number | undefined) => ({ idle: idle(0), freeSites: 0, action });

  it("is unknown until the board has drawn the action the turn began with", () => {
    expect(readinessOfTurn(drawn(4), 7)).toBeUndefined();
    expect(readinessOfTurn(drawn(6), 7)).toBeUndefined();
    expect(readinessOfTurn(drawn(7), 7)).toEqual(drawn(7));
    // The turn goes on: the viewer's own orders leave it known.
    expect(readinessOfTurn(drawn(9), 7)).toEqual(drawn(9));
  });

  it("is unknown on a board being read, before one is laid, and before the match has said", () => {
    expect(readinessOfTurn(drawn(undefined), 7)).toBeUndefined();
    expect(readinessOfTurn(undefined, 7)).toBeUndefined();
    expect(readinessOfTurn(drawn(7), null)).toBeUndefined();
  });
});

describe("isEndTurnAskSettled", () => {
  const readiness = { idle: idle(1), freeSites: 0 };
  const open = {
    readiness,
    residue: "1 unit has not moved. Ending the turn cannot be undone.",
    ask: "residue" as const,
    viewerSlot: 0,
    activeSlot: 0,
  };

  it("keeps a question open on the viewer's own turn with something left", () => {
    expect(isEndTurnAskSettled(open)).toBe(false);
    expect(isEndTurnAskSettled({ ...open, residue: null, ask: "chord" })).toBe(false);
  });

  it("puts a question away once its turn has passed", () => {
    expect(isEndTurnAskSettled({ ...open, activeSlot: 1 })).toBe(true);
    expect(isEndTurnAskSettled({ ...open, residue: null, ask: "chord", activeSlot: 1 })).toBe(true);
    expect(isEndTurnAskSettled({ ...open, viewerSlot: null })).toBe(true);
  });

  it("never leaves a watcher a question, on a finished match included", () => {
    const watched = { ...open, residue: null, ask: "chord" as const, viewerSlot: null };
    expect(isEndTurnAskSettled(watched)).toBe(true);
    expect(isEndTurnAskSettled({ ...watched, activeSlot: null })).toBe(true);
    expect(isEndTurnAskSettled({ ...watched, viewerSlot: undefined })).toBe(true);
  });

  it("puts a question about what was left away once nothing is", () => {
    expect(isEndTurnAskSettled({ ...open, residue: null })).toBe(true);
    expect(isEndTurnAskSettled({ ...open, readiness: undefined })).toBe(true);
  });
});

describe("endTurnAnswer", () => {
  const chord = { key: "Enter", ctrlKey: true, repeat: false };

  it("confirms on a second press of the chord", () => {
    expect(endTurnAnswer(chord, false)).toBe("confirm");
  });

  it("swallows the chord held down, and one while the turn is ending", () => {
    expect(endTurnAnswer({ ...chord, repeat: true }, false)).toBe("swallow");
    expect(endTurnAnswer(chord, true)).toBe("swallow");
  });

  it("leaves every other key to the dialog", () => {
    expect(endTurnAnswer({ ...chord, ctrlKey: false }, false)).toBe("ignore");
    expect(endTurnAnswer({ ...chord, key: "Escape" }, false)).toBe("ignore");
  });
});
