import { describe, expect, it } from "vitest";
import type { Observation, ObservedEvent, ObservedUnit } from "#/wasm/awbrn_wasm.js";
import { seenActionSummary } from "./transition_summary.ts";

function unit(id: number, kind: ObservedUnit["kind"], position: [number, number]): ObservedUnit {
  return {
    ref: { type: "friendly", unit: id },
    kind,
    owner: "p1",
    hp: 100,
    fuel: 99,
    ammo: 0,
    action: "done",
    concealment: "exposed",
    location: { type: "board", position },
  } as unknown as ObservedUnit;
}

function seen(events: ObservedEvent[], units: ObservedUnit[] = []) {
  return { post: { units } as unknown as Observation, events };
}

const moved = (id: number, from: [number, number], to: [number, number]): ObservedEvent => ({
  type: "unit-moved",
  unit: { type: "friendly", unit: id },
  from,
  to,
  path: [from, to],
});

describe("an action as a seat was shown it", () => {
  it("says a move and a wait in place, with the unit and where it stands", () => {
    const infantry = unit(4, "infantry", [11, 3]);
    expect(seenActionSummary(seen([moved(4, [9, 3], [11, 3])], [infantry]))).toEqual({
      unit: "infantry",
      verb: "Moves",
      tile: { x: 11, y: 3 },
    });
    expect(seenActionSummary(seen([moved(4, [11, 3], [11, 3])], [infantry]))?.verb).toBe("Waits");
  });

  it("says an attack, and a shot from where the unit stands", () => {
    const tank = unit(7, "tank", [5, 5]);
    const combat: ObservedEvent = {
      type: "combat-engaged",
      attacker: { type: "friendly", unit: 7 },
      defender: { type: "enemy", position: [6, 5] },
    };
    expect(seenActionSummary(seen([moved(7, [4, 5], [5, 5]), combat], [tank]))?.verb).toBe(
      "Attacks",
    );
    expect(seenActionSummary(seen([combat], [tank]))).toEqual({
      unit: "tank",
      verb: "Fires",
      tile: { x: 5, y: 5 },
    });
  });

  it("says a capture of the tile the unit stands on", () => {
    const capture = {
      type: "tile-changed",
      position: [2, 8],
      tile: { capture_points: 10 },
      reason: "capture-changed",
    } as unknown as ObservedEvent;
    expect(
      seenActionSummary(seen([moved(1, [2, 7], [2, 8]), capture], [unit(1, "mech", [2, 8])])),
    ).toEqual({ unit: "mech", verb: "Captures", tile: { x: 2, y: 8 } });
    const taken = {
      type: "tile-changed",
      position: [2, 8],
      tile: { owner: "p1" },
      reason: "tile-owner-changed",
    } as unknown as ObservedEvent;
    expect(
      seenActionSummary(seen([moved(1, [2, 8], [2, 8]), taken], [unit(1, "mech", [2, 8])]))?.verb,
    ).toBe("Captures");
  });

  it("says no capture of a property let go by an army leaving the match", () => {
    // Another army resigns off its turn: its property under this seat's
    // mech goes to nobody, and no unit moved.
    const letGo = {
      type: "tile-changed",
      position: [2, 8],
      tile: { owner: null },
      reason: "tile-owner-changed",
    } as unknown as ObservedEvent;
    expect(seenActionSummary(seen([letGo], [unit(1, "mech", [2, 8])]))).toBeNull();
    // Taken by the unit standing there, unseen moving, it is a capture.
    const taken = { ...letGo, tile: { owner: "p1" } } as unknown as ObservedEvent;
    expect(seenActionSummary(seen([taken], [unit(1, "mech", [2, 8])]))?.verb).toBe("Captures");
  });

  it("says a move off a property half taken, not a capture of it", () => {
    // The count left behind goes back to full, which is not a capture.
    const reset = {
      type: "tile-changed",
      position: [2, 2],
      tile: { capture_points: 20 },
      reason: "capture-changed",
    } as unknown as ObservedEvent;
    expect(
      seenActionSummary(seen([moved(1, [2, 2], [4, 2]), reset], [unit(1, "infantry", [4, 2])])),
    ).toEqual({ unit: "infantry", verb: "Moves", tile: { x: 4, y: 2 } });
  });

  it("names the unit that boards a transport, not the transport", () => {
    const loaded = {
      type: "unit-changed",
      unit: { type: "friendly", unit: 1 },
      state: { ...unit(1, "infantry", [3, 2]), location: { type: "loaded", transport: 2 } },
      reason: "unit-loaded",
    } as unknown as ObservedEvent;
    const cargo = {
      ...unit(1, "infantry", [3, 2]),
      location: { type: "loaded", transport: 2 },
    } as unknown as ObservedUnit;
    expect(
      seenActionSummary(seen([moved(1, [2, 2], [3, 2]), loaded], [cargo, unit(2, "apc", [3, 2])])),
    ).toEqual({ unit: "infantry", verb: "Loads", tile: { x: 3, y: 2 } });
  });

  it("does not name an enemy that left sight for what stands where it stopped", () => {
    const enemyMoved: ObservedEvent = {
      type: "unit-moved",
      unit: { type: "enemy", position: [2, 2] },
      from: [2, 2],
      to: [3, 2],
      path: [
        [2, 2],
        [3, 2],
      ],
    };
    const gone: ObservedEvent = {
      type: "unit-disappeared",
      unit: { type: "enemy", position: [3, 2] },
      position: [3, 2],
    };
    expect(seenActionSummary(seen([enemyMoved, gone], [unit(2, "apc", [3, 2])]))).toEqual({
      unit: null,
      verb: "Moves",
      tile: { x: 3, y: 2 },
    });
    // A unit leaving sight elsewhere says nothing of the one that moved.
    const goneElsewhere: ObservedEvent = { ...gone, position: [7, 7] };
    expect(
      seenActionSummary(seen([enemyMoved, goneElsewhere], [unit(2, "tank", [3, 2])]))?.unit,
    ).toBe("tank");
  });

  it("says a build only where the seat was seen to pay for it", () => {
    const appeared = {
      type: "unit-appeared",
      unit: unit(9, "recon", [3, 3]),
      position: [3, 3],
    } as unknown as ObservedEvent;
    const paid = {
      type: "player-changed",
      player: "p1",
      state: {},
      reason: "unit-production",
    } as unknown as ObservedEvent;
    expect(seenActionSummary(seen([appeared, paid]))).toEqual({
      unit: "recon",
      verb: "Built",
      tile: { x: 3, y: 3 },
    });
    // An enemy coming into sight under fog is not a build.
    expect(seenActionSummary(seen([appeared]))).toBeNull();
  });

  it("leaves a turn's end, with the next turn's repairs, to the turn", () => {
    const turn = { type: "public-event", kind: "turn-selected" } as ObservedEvent;
    const repaired = {
      type: "unit-changed",
      unit: { type: "friendly", unit: 4 },
      state: unit(4, "infantry", [1, 1]),
      reason: "unit-repair",
    } as unknown as ObservedEvent;
    expect(seenActionSummary(seen([turn, repaired]))).toBeNull();
  });

  it("says nothing of an action it was not shown", () => {
    expect(seenActionSummary(seen([]))).toBeNull();
  });
});
