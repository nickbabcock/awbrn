import { describe, expect, it } from "vitest";
import type { ArmyView } from "./Armies.tsx";
import { lastStanding, pickFlanks } from "./flanks.ts";

function view(
  playerId: number,
  options: Partial<{ viewer: boolean; out: boolean; team: string }> = {},
) {
  return {
    army: { entry: { playerId, eliminated: options.out ?? false, team: options.team } },
    isViewer: options.viewer ?? false,
  } as unknown as ArmyView;
}

function slots(views: ArmyView[], moverSlot: number | null) {
  const { near, far, others } = pickFlanks(views, moverSlot);
  const slot = (each: ArmyView | null) => each?.army.entry.playerId ?? null;
  return { near: slot(near), far: slot(far), others: others.map(slot) };
}

describe("pickFlanks", () => {
  const duel = [view(0), view(1, { viewer: true })];
  const six = [
    view(0),
    view(1, { viewer: true }),
    view(2, { out: true }),
    view(3),
    view(4),
    view(5),
  ];

  it("keeps each side of a duel where it is as the turn passes", () => {
    expect(slots(duel, 1)).toEqual({ near: 1, far: 0, others: [] });
    expect(slots(duel, 0)).toEqual({ near: 1, far: 0, others: [] });
  });

  it("puts whoever moves next across from you on your turn", () => {
    expect(slots(six, 1)).toEqual({ near: 1, far: 3, others: [4, 5, 0, 2] });
  });

  it("puts the mover across from you, and the rest in the order they follow", () => {
    expect(slots(six, 4)).toEqual({ near: 1, far: 4, others: [5, 0, 3, 2] });
  });

  it("gives somebody watching the first army, whoever moves", () => {
    const watched = [view(0), view(1), view(2)];
    expect(slots(watched, 0)).toEqual({ near: 0, far: 1, others: [2] });
    expect(slots(watched, 2)).toEqual({ near: 0, far: 2, others: [1] });
  });

  it("puts an ally on the move across from you, as anybody else", () => {
    const teams = [
      view(0, { viewer: true, team: "team-1" }),
      view(1, { team: "team-2" }),
      view(2, { team: "team-1" }),
      view(3, { team: "team-2" }),
    ];
    expect(slots(teams, 2)).toEqual({ near: 0, far: 2, others: [3, 1] });
  });

  it("holds a page with no armies yet", () => {
    expect(slots([], null)).toEqual({ near: null, far: null, others: [] });
  });
});

describe("lastStanding", () => {
  it("is the army or the team left, and nobody while two sides stand", () => {
    expect(lastStanding([view(0, { out: true }), view(1)])).toEqual([1]);
    expect(lastStanding([view(0), view(1)])).toEqual([]);
    expect(lastStanding([view(0, { out: true }), view(1), view(2)])).toEqual([]);
    const allies = [view(1, { team: "team-2" }), view(2, { team: "team-2" })];
    expect(lastStanding([view(0, { out: true, team: "team-1" }), ...allies])).toEqual([1, 2]);
    expect(lastStanding(allies)).toEqual([]);
  });
});
