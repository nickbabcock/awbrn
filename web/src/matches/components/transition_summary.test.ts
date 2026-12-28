import { describe, expect, it } from "vitest";
import type { Observation, ObservedEvent, ObservedUnit } from "#/wasm/awbrn_wasm.js";
import type { OwnerNames } from "#/matches/log_line.ts";
import { shown } from "../../../test/log_words.ts";
import {
  seenActionOutcome,
  seenLogLine,
  type SeenAction,
  type Viewer,
} from "./transition_summary.ts";

/** An action's log line as the page shows it: the words the line comes to. */
function seenActionSummary(
  action: SeenAction,
  pre: Observation | null = null,
  viewer: Viewer = "seat",
  names: OwnerNames = () => null,
) {
  return shown(seenLogLine(action, pre, viewer), names, viewer);
}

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
      verb: "Moved",
      tile: { x: 11, y: 3 },
    });
    expect(seenActionSummary(seen([moved(4, [11, 3], [11, 3])], [infantry]))?.verb).toBe("Waited");
  });

  it("says a move a hidden unit stopped short as stopped, where it stopped", () => {
    const tank = unit(4, "tank", [5, 9]);
    const stopped: ObservedEvent = {
      type: "movement-stopped",
      unit: { type: "friendly", unit: 4 },
    };
    expect(seenActionSummary(seen([moved(4, [7, 9], [5, 9]), stopped], [tank]))).toEqual({
      unit: "tank",
      verb: "Stopped",
      tile: { x: 5, y: 9 },
    });
  });

  it("says an attack on what it hit, moved or not, placed on the target", () => {
    const tank = unit(7, "tank", [5, 5]);
    const combat: ObservedEvent = {
      type: "combat-engaged",
      attacker: { type: "friendly", unit: 7 },
      defender: { type: "enemy", position: [6, 5] },
    };
    const target = enemy("infantry", [6, 5], 4);
    const attacked = {
      unit: "tank",
      verb: "Attacked",
      object: "Infantry",
      tile: { x: 6, y: 5 },
    };
    expect(seenActionSummary(seen([moved(7, [4, 5], [5, 5]), combat], [tank, target]))).toEqual(
      attacked,
    );
    expect(seenActionSummary(seen([combat], [tank, target]))).toEqual(attacked);
    // A target the seat cannot name is still placed.
    expect(seenActionSummary(seen([combat], [tank]))).toEqual({ ...attacked, object: "a unit" });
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
    ).toEqual({ unit: "mech", verb: "Began capturing", object: "property", tile: { x: 2, y: 8 } });
    const taken = {
      type: "tile-changed",
      position: [2, 8],
      tile: { terrain: "city", owner: "p1" },
      reason: "tile-owner-changed",
    } as unknown as ObservedEvent;
    expect(
      seenActionSummary(seen([moved(1, [2, 8], [2, 8]), taken], [unit(1, "mech", [2, 8])])),
    ).toEqual({ unit: "mech", verb: "Captured", object: "City", tile: { x: 2, y: 8 } });
    // An HQ taken is named for what it was, from the board before.
    const pre = board([], [[], [], [], [], [], [], [], [], ["plain", "plain", "hq"]]);
    expect(
      seenActionSummary(seen([moved(1, [2, 8], [2, 8]), taken], [unit(1, "mech", [2, 8])]), pre)
        ?.object,
    ).toBe("HQ");
  });

  it("says no capture of a property let go by an army leaving the match", () => {
    // Another army resigns off its turn: its city under this seat's mech goes
    // to nobody, and no unit moved.
    const letGo = {
      type: "tile-changed",
      position: [2, 8],
      tile: { terrain: "city", owner: null },
      reason: "tile-owner-changed",
    } as unknown as ObservedEvent;
    expect(seenActionSummary(seen([letGo], [unit(1, "mech", [2, 8])]))).toBeNull();
    // Taken by the unit standing there, unseen moving, it is a capture.
    const taken = { ...letGo, tile: { terrain: "city", owner: "p1" } } as unknown as ObservedEvent;
    expect(seenActionSummary(seen([taken], [unit(1, "mech", [2, 8])]))?.verb).toBe("Captured");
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
    ).toEqual({ unit: "infantry", verb: "Moved", tile: { x: 4, y: 2 } });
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
    ).toEqual({ unit: "infantry", verb: "Loaded into", object: "APC", tile: { x: 3, y: 2 } });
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
      verb: "Moved",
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

  describe("a kill, as the seat that lost the unit saw it", () => {
    // Misty's recon moved to (7, 6) and destroyed Ash's infantry at (7, 7).
    const enemyMoved: ObservedEvent = {
      type: "unit-moved",
      unit: { type: "enemy", position: [7, 6] },
      from: [7, 2],
      to: [7, 6],
      path: [],
    };
    const fire: ObservedEvent = {
      type: "combat-engaged",
      attacker: { type: "enemy", position: [7, 6] },
      defender: { type: "friendly", unit: 3 },
    };
    const fell: ObservedEvent = {
      type: "unit-removed",
      unit: { type: "friendly", unit: 3 },
      reason: "combat",
    };
    const pre = board([enemy("recon", [7, 2], 10), { ...unit(3, "infantry", [7, 7]), hp: 40 }]);
    const post = board([enemy("recon", [7, 6], 10)]);

    it("names the attacker, the unit lost and where it stood", () => {
      expect(seenActionSummary({ post, events: [enemyMoved, fire, fell] }, pre)).toEqual({
        unit: "recon",
        verb: "Destroyed",
        object: "your Infantry",
        tile: { x: 7, y: 7 },
      });
      const outcome = seenActionOutcome({ post, events: [enemyMoved, fire, fell] }, pre);
      expect(outcome).toEqual({
        type: "attack",
        tile: { x: 7, y: 7 },
        attacker: {
          kind: "recon",
          isOwn: false,
          owner: "p2",
          before: 10,
          after: 10,
          isDestroyed: false,
        },
        defender: { kind: "infantry", isOwn: true, before: 4, after: 0, isDestroyed: true },
      });
    });

    it("names each side by its player to somebody watching, and neither as theirs", () => {
      const nameOf = (owner: string) => ({ p1: "Ash", p2: "Misty" })[owner] ?? null;
      const action = { post, events: [enemyMoved, fire, fell] };
      expect(seenActionSummary(action, pre, "watcher", nameOf)).toEqual({
        unit: "recon",
        verb: "Destroyed",
        object: "Ash's Infantry",
        tile: { x: 7, y: 7 },
      });
      expect(seenActionOutcome(action, pre, "watcher")).toEqual({
        type: "attack",
        tile: { x: 7, y: 7 },
        attacker: {
          kind: "recon",
          isOwn: false,
          owner: "p2",
          before: 10,
          after: 10,
          isDestroyed: false,
        },
        defender: {
          kind: "infantry",
          isOwn: false,
          owner: "p1",
          before: 4,
          after: 0,
          isDestroyed: true,
        },
      });
      // A unit whose player is not known is named by its kind alone.
      expect(seenActionSummary(action, pre, "watcher")).toEqual({
        unit: "recon",
        verb: "Destroyed",
        object: "Infantry",
        tile: { x: 7, y: 7 },
      });
      // The line names no player: it carries the owner for the page to name.
      expect(seenLogLine(action, pre, "watcher")).toEqual({
        kind: "attacked",
        unit: "recon",
        result: "destroyed",
        target: { isOwn: false, unit: "infantry", owner: "p1" },
        tile: { x: 7, y: 7 },
      });
    });

    it("tells a seat whose another's unit is only beside its own of that kind", () => {
      const nameOf = (owner: string) => ({ p1: "Ash", p2: "Misty" })[owner] ?? null;
      const action = { post, events: [enemyMoved, fire, fell] };
      const outcome = seenActionOutcome(action, pre, "seat");
      expect(outcome?.type === "attack" && outcome.attacker.owner).toBe("p2");
      expect(outcome?.type === "attack" && "owner" in outcome.defender).toBe(false);
      // The seat's own Recon fires on another's: that one is named by its
      // player in the log line, as one of a different kind would not be.
      const own = board([unit(3, "recon", [7, 7]), enemy("recon", [7, 6], 10)]);
      const shot: ObservedEvent = {
        type: "combat-engaged",
        attacker: { type: "friendly", unit: 3 },
        defender: { type: "enemy", position: [7, 6] },
      };
      const hurt = board([unit(3, "recon", [7, 7]), enemy("recon", [7, 6], 4)]);
      expect(seenActionSummary({ post: hurt, events: [shot] }, own, "seat", nameOf)).toMatchObject({
        unit: "recon",
        verb: "Attacked",
        object: "Misty's Recon",
      });
      // The line carries the owner for the page, which names the player, or
      // the enemy where it cannot.
      const line = seenLogLine({ post: hurt, events: [shot] }, own, "seat");
      expect(line).toMatchObject({ target: { isOwn: false, unit: "recon", owner: "p2" } });
      expect(shown(line, () => null)?.object).toBe("enemy Recon");
      const tank = board([unit(3, "tank", [7, 7]), enemy("recon", [7, 6], 10)]);
      const tankHurt = board([unit(3, "tank", [7, 7]), enemy("recon", [7, 6], 4)]);
      const other = seenLogLine({ post: tankHurt, events: [shot] }, tank, "seat");
      expect(other).toMatchObject({ unit: "tank", target: { isOwn: false, unit: "recon" } });
      expect(shown(other, nameOf)).toMatchObject({
        unit: "tank",
        verb: "Attacked",
        object: "Recon",
      });
    });

    it("names a shot from where the shooter stands, an indirect one too", () => {
      const artilleryFire: ObservedEvent = {
        type: "combat-engaged",
        attacker: { type: "enemy", position: [7, 4] },
        defender: { type: "friendly", unit: 3 },
      };
      const shooter = enemy("artillery", [7, 4], 10);
      expect(
        seenActionSummary(
          { post: board([shooter]), events: [artilleryFire, fell] },
          board([shooter, { ...unit(3, "infantry", [7, 7]), hp: 40 }]),
        ),
      ).toEqual({
        unit: "artillery",
        verb: "Destroyed",
        object: "your Infantry",
        tile: { x: 7, y: 7 },
      });
    });
  });

  it("says an attacker the reply destroyed lost to its target", () => {
    const combat: ObservedEvent = {
      type: "combat-engaged",
      attacker: { type: "friendly", unit: 7 },
      defender: { type: "enemy", position: [6, 5] },
    };
    const fell: ObservedEvent = {
      type: "unit-removed",
      unit: { type: "friendly", unit: 7 },
      reason: "combat-counter",
    };
    const pre = board([{ ...unit(7, "infantry", [5, 5]), hp: 10 }, enemy("tank", [6, 5], 10)]);
    expect(
      seenActionSummary({ post: board([enemy("tank", [6, 5], 10)]), events: [combat, fell] }, pre),
    ).toEqual({ unit: "infantry", verb: "Lost to", object: "Tank", tile: { x: 6, y: 5 } });
  });

  it("says a shot at a pipe seam, and the seam broken", () => {
    const hit = (hp: number, terrain = "pipe-seam") =>
      ({
        type: "tile-changed",
        position: [10, 0],
        tile: { terrain, destructible_hp: hp },
        reason: "destructible-damaged",
      }) as unknown as ObservedEvent;
    const infantry = unit(2, "infantry", [9, 0]);
    expect(seenActionSummary(seen([moved(2, [7, 0], [9, 0]), hit(55)], [infantry]))).toEqual({
      unit: "infantry",
      verb: "Attacked",
      object: "Pipe Seam",
      tile: { x: 10, y: 0 },
    });
    expect(
      seenActionSummary(seen([moved(2, [9, 0], [9, 0]), hit(0, "plain")], [infantry]))?.verb,
    ).toBe("Destroyed");
  });

  it("says the seat's own shot at a pipe seam as a shot, not as its shooter hit", () => {
    const seam = {
      type: "tile-changed",
      position: [8, 0],
      tile: { terrain: "pipe-seam", destructible_hp: 80 },
      reason: "destructible-damaged",
    } as unknown as ObservedEvent;
    // Firing spends ammo, which comes as a change by combat to the shooter.
    const fired = (shooter: ObservedUnit, reason: string): ObservedEvent =>
      ({
        type: "unit-changed",
        unit: shooter.ref,
        state: { ...shooter, ammo: shooter.ammo - 1 },
        reason,
      }) as unknown as ObservedEvent;
    const artillery = { ...unit(4, "artillery", [8, 2]), ammo: 9 } as ObservedUnit;
    // An artillery fires where it stands, so nothing moved.
    const shot = seen(
      [fired(artillery, "combat"), seam, fired(artillery, "attack")],
      [{ ...artillery, ammo: 8 } as ObservedUnit],
    );
    const said = { unit: "artillery", verb: "Attacked", object: "Pipe Seam", tile: { x: 8, y: 0 } };
    expect(seenActionSummary(shot, board([artillery]))).toEqual(said);
    expect(seenActionOutcome(shot, board([artillery]))).toBeNull();
    expect(seenActionSummary(shot)).toEqual(said);
    expect(seenActionOutcome(shot, null)).toBeNull();

    // A tank already hurt moves up and fires: on readback its health is no
    // sign it was hit.
    const tank = { ...unit(5, "tank", [7, 2]), hp: 70, ammo: 9 } as ObservedUnit;
    const there = { ...tank, location: { type: "board", position: [8, 1] } } as ObservedUnit;
    const tankShot = seen(
      [moved(5, [7, 2], [8, 1]), fired(there, "combat"), seam, fired(there, "attack")],
      [{ ...there, ammo: 8 } as ObservedUnit],
    );
    const tankSaid = { unit: "tank", verb: "Attacked", object: "Pipe Seam", tile: { x: 8, y: 0 } };
    expect(seenActionSummary(tankShot, board([tank]))).toEqual(tankSaid);
    expect(seenActionSummary(tankShot)).toEqual(tankSaid);
    expect(seenActionOutcome(tankShot, null)).toBeNull();
  });

  it("does not take a change by combat that cost no health for a hit", () => {
    // The seat's tank answered fire it could not see, spending ammo and
    // losing nothing.
    const tank = { ...unit(6, "tank", [4, 4]), ammo: 9 } as ObservedUnit;
    const replied = {
      type: "unit-changed",
      unit: tank.ref,
      state: { ...tank, ammo: 8 },
      reason: "combat",
    } as unknown as ObservedEvent;
    const after = [{ ...tank, ammo: 8 } as ObservedUnit];
    expect(seenActionOutcome(seen([replied], after), board([tank]))).toBeNull();
    expect(seenActionOutcome(seen([replied], after), null)).toBeNull();
    // A hurt unit, read back, is taken as hit unless it was the shooter.
    const hurt = { ...tank, hp: 60 } as ObservedUnit;
    const struck = { ...(replied as object), state: hurt } as unknown as ObservedEvent;
    expect(seenActionOutcome(seen([struck], [hurt]), board([tank]))?.type).toBe("hit");
    expect(seenActionOutcome(seen([struck], [hurt]), null)?.type).toBe("hit");
  });

  it("says cargo put down, the seat's own and an enemy's", () => {
    const apc = unit(10, "apc", [6, 3]);
    const unloaded = {
      type: "unit-changed",
      unit: { type: "friendly", unit: 9 },
      state: unit(9, "mech", [7, 3]),
      reason: "unit-unloaded",
    } as unknown as ObservedEvent;
    const landed = {
      summary: { unit: "apc", verb: "Unloaded", object: "Mech", tile: { x: 7, y: 3 } },
    };
    expect(
      seenActionSummary(
        seen([moved(10, [6, 3], [6, 3]), unloaded], [apc, unit(9, "mech", [7, 3])]),
      ),
    ).toEqual(landed.summary);
    // An enemy's cargo comes into sight beside its transport.
    const enemyMoved: ObservedEvent = {
      type: "unit-moved",
      unit: { type: "enemy", position: [6, 3] },
      from: [6, 3],
      to: [6, 3],
      path: [],
    };
    const appeared = {
      type: "unit-appeared",
      unit: enemy("mech", [7, 3], 10),
      position: [7, 3],
    } as unknown as ObservedEvent;
    expect(
      seenActionSummary(
        seen([enemyMoved, appeared], [enemy("apc", [6, 3], 10), enemy("mech", [7, 3], 10)]),
      ),
    ).toEqual(landed.summary);
  });

  it("says a standalone unload of the transport, or of no one when it cannot say which", () => {
    const apc = unit(10, "apc", [6, 3]);
    const aboard = {
      ...unit(9, "infantry", [6, 3]),
      location: { type: "cargo", transport: 10, slot: 0 },
    } as unknown as ObservedUnit;
    const landed = unit(9, "infantry", [6, 4]);
    const unloaded = {
      type: "unit-changed",
      unit: { type: "friendly", unit: 9 },
      state: landed,
      reason: "unit-unloaded",
    } as unknown as ObservedEvent;
    // The move came as its own order; this one only puts the cargo down.
    expect(seenActionSummary(seen([unloaded], [apc, landed]), board([apc, aboard]))).toEqual({
      unit: "apc",
      verb: "Unloaded",
      object: "Infantry",
      tile: { x: 6, y: 4 },
    });
    // Read back with no board before, the cargo is not taken for its carrier.
    expect(seenActionSummary(seen([unloaded], [apc, landed]))).toEqual({
      unit: null,
      verb: "Unloaded",
      object: "Infantry",
      tile: { x: 6, y: 4 },
    });
  });

  it("says an enemy transport that came into sight and unloaded, and only the cargo of one unseen", () => {
    const apcCame = {
      type: "unit-appeared",
      unit: enemy("apc", [11, 3], 10),
      position: [11, 3],
    } as unknown as ObservedEvent;
    const infantryCame = {
      type: "unit-appeared",
      unit: enemy("infantry", [11, 4], 10),
      position: [11, 4],
    } as unknown as ObservedEvent;
    const both = [enemy("apc", [11, 3], 10), enemy("infantry", [11, 4], 10)];
    expect(seenActionSummary(seen([apcCame, infantryCame], both))).toEqual({
      unit: "apc",
      verb: "Unloaded",
      object: "Infantry",
      tile: { x: 11, y: 4 },
    });
    // The transport stayed in the fog: the seat sees only its cargo arrive.
    expect(seenActionSummary(seen([infantryCame], [enemy("infantry", [11, 4], 10)]))).toEqual({
      unit: "infantry",
      verb: "Came into sight",
      tile: { x: 11, y: 4 },
    });
    // A unit that cannot carry what came beside it unloaded nothing.
    const tankCame = {
      type: "unit-appeared",
      unit: enemy("tank", [11, 3], 10),
      position: [11, 3],
    } as unknown as ObservedEvent;
    expect(seenActionSummary(seen([tankCame, infantryCame], both))?.verb).toBe("Came into sight");
  });

  it("says an enemy coming into sight, and going out of it, under fog", () => {
    const appeared = {
      type: "unit-appeared",
      unit: enemy("recon", [6, 14], 10),
      position: [6, 14],
    } as unknown as ObservedEvent;
    expect(seenActionSummary(seen([appeared], [enemy("recon", [6, 14], 10)]))).toEqual({
      unit: "recon",
      verb: "Came into sight",
      tile: { x: 6, y: 14 },
    });
    const left: ObservedEvent = {
      type: "unit-disappeared",
      unit: { type: "enemy", position: [6, 14] },
      position: [6, 14],
    };
    const fogged = board([], [["plain"]]);
    expect(
      seenActionSummary({ post: fogged, events: [left] }, board([enemy("recon", [6, 14], 10)])),
    ).toEqual({
      unit: "recon",
      verb: "Went out of sight",
      tile: { x: 6, y: 14 },
    });
    // Without fog, a unit leaving the board alive has boarded a transport.
    const clear = {
      post: { units: [], board: { tiles: [] }, settings: { fog: false } } as unknown as Observation,
    };
    expect(
      seenActionSummary({ ...clear, events: [left] }, board([enemy("infantry", [6, 14], 10)])),
    ).toEqual({ unit: "infantry", verb: "Loaded into", object: "a transport", tile: null });
    // Unless it may have hidden, as a Sub that dives does.
    expect(
      seenActionSummary({ ...clear, events: [left] }, board([enemy("sub", [6, 14], 10)])),
    ).toEqual({ unit: "sub", verb: "Went out of sight", tile: { x: 6, y: 14 } });
    // Or one the board before does not show, which may be such a Sub.
    expect(seenActionSummary({ ...clear, events: [left] })).toEqual({
      unit: null,
      verb: "Went out of sight",
      tile: { x: 6, y: 14 },
    });
  });

  it("says fire from out of sight on the seat's unit, and not what fired", () => {
    const apc = unit(3, "apc", [13, 10]);
    const hit = {
      type: "unit-changed",
      unit: { type: "friendly", unit: 3 },
      state: { ...apc, hp: 30 },
      reason: "combat",
    } as unknown as ObservedEvent;
    const hurt = { ...apc, hp: 30 } as ObservedUnit;
    expect(seenActionSummary(seen([hit], [hurt]), board([apc]))).toEqual({
      unit: null,
      verb: "Hit",
      subject: "your APC",
      tile: { x: 13, y: 10 },
    });
    expect(seenActionOutcome(seen([hit], [hurt]), board([apc]))).toEqual({
      type: "hit",
      tile: { x: 13, y: 10 },
      unit: { kind: "apc", isOwn: true, before: 10, after: 3, isDestroyed: false },
    });
    const removed: ObservedEvent = {
      type: "unit-removed",
      unit: { type: "friendly", unit: 3 },
      reason: "combat",
    };
    expect(seenActionSummary(seen([removed]), board([apc]))).toEqual({
      unit: null,
      verb: "Destroyed",
      subject: "your APC",
      tile: { x: 13, y: 10 },
    });
    // Read back from a moment with no board before it, the unit is still the seat's.
    expect(seenActionSummary(seen([removed]))).toEqual({
      unit: null,
      verb: "Destroyed",
      subject: "your unit",
      tile: null,
    });
  });

  it("says a kill read back without the board before it, by what the events say", () => {
    const tank = enemy("tank", [16, 9], 9);
    const fire: ObservedEvent = {
      type: "combat-engaged",
      attacker: { type: "enemy", position: [16, 9] },
      defender: { type: "friendly", unit: 8 },
    };
    const removed: ObservedEvent = {
      type: "unit-removed",
      unit: { type: "friendly", unit: 8 },
      reason: "combat",
    };
    // Not placed on the attacker's tile, and not taken for a plain attack.
    expect(seenActionSummary(seen([fire, removed], [tank]))).toEqual({
      unit: "tank",
      verb: "Destroyed",
      object: "your unit",
      tile: null,
    });
    // An enemy target is placed by where it stood.
    const mine = unit(2, "tank", [16, 8]);
    const shot: ObservedEvent = {
      type: "combat-engaged",
      attacker: { type: "friendly", unit: 2 },
      defender: { type: "enemy", position: [16, 9] },
    };
    const gone: ObservedEvent = {
      type: "unit-removed",
      unit: { type: "enemy", position: [16, 9] },
      reason: "combat",
    };
    expect(seenActionSummary(seen([shot, gone], [mine]))).toEqual({
      unit: "tank",
      verb: "Destroyed",
      object: "a unit",
      tile: { x: 16, y: 9 },
    });
  });

  it("says a load under fog where the unit had nowhere out of sight to go", () => {
    const left: ObservedEvent = {
      type: "unit-disappeared",
      unit: { type: "enemy", position: [2, 1] },
      position: [2, 1],
    };
    const apc = enemy("apc", [3, 1], 10);
    const sight = (visibility: string) =>
      Array.from({ length: 12 }, () =>
        Array.from({ length: 12 }, () => ({ terrain: "plain", visibility })),
      );
    const post = (visibility: string) =>
      ({ units: [apc], board: { tiles: sight(visibility) } }) as unknown as Observation;
    const pre = board([enemy("infantry", [2, 1], 10), apc]);
    expect(seenActionSummary({ post: post("visible"), events: [left] }, pre)).toEqual({
      unit: "infantry",
      verb: "Loaded into",
      object: "APC",
      tile: { x: 3, y: 1 },
    });
    expect(seenActionSummary({ post: post("fogged"), events: [left] }, pre)).toEqual({
      unit: "infantry",
      verb: "Went out of sight",
      tile: { x: 2, y: 1 },
    });
  });

  it("says no load where a teleporter in a vehicle's reach could have taken it away", () => {
    const left: ObservedEvent = {
      type: "unit-disappeared",
      unit: { type: "enemy", position: [2, 1] },
      position: [2, 1],
    };
    const lander = enemy("lander", [3, 1], 10);
    const post = (teleporter: boolean) =>
      ({
        units: [lander],
        board: {
          tiles: Array.from({ length: 12 }, (_, y) =>
            Array.from({ length: 12 }, (_, x) => ({
              terrain: teleporter && x === 5 && y === 1 ? "teleporter" : "plain",
              visibility: "visible",
            })),
          ),
        },
      }) as unknown as Observation;
    const pre = board([enemy("tank", [2, 1], 10), lander]);
    expect(seenActionSummary({ post: post(false), events: [left] }, pre)).toEqual({
      unit: "tank",
      verb: "Loaded into",
      object: "Lander",
      tile: { x: 3, y: 1 },
    });
    expect(seenActionSummary({ post: post(true), events: [left] }, pre)?.verb).toBe(
      "Went out of sight",
    );
  });

  it("says a load in sight where fog lies only beyond the soldier's walk", () => {
    const left: ObservedEvent = {
      type: "unit-disappeared",
      unit: { type: "enemy", position: [5, 5] },
      position: [5, 5],
    };
    const apc = enemy("apc", [4, 5], 10);
    // In sight within three steps of where the infantry stood; fogged beyond.
    const tiles = (terrainAt: (x: number, y: number) => string = () => "plain") =>
      Array.from({ length: 12 }, (_, y) =>
        Array.from({ length: 12 }, (_, x) => ({
          terrain: terrainAt(x, y),
          visibility: Math.abs(x - 5) + Math.abs(y - 5) <= 3 ? "visible" : "fogged",
        })),
      );
    const post = (powered: boolean, terrainAt?: (x: number, y: number) => string) =>
      ({
        units: [apc],
        board: { tiles: tiles(terrainAt) },
        players: [
          { id: "p2", commanders: [], power_state: powered ? { type: "cop" } : { type: "none" } },
        ],
      }) as unknown as Observation;
    const pre = board([enemy("infantry", [5, 5], 10), apc]);
    const loaded = { unit: "infantry", verb: "Loaded into", object: "APC", tile: { x: 4, y: 5 } };
    expect(seenActionSummary({ post: post(false), events: [left] }, pre)).toEqual(loaded);
    // A power could carry it two tiles further, into the fog.
    expect(seenActionSummary({ post: post(true), events: [left] }, pre)?.verb).toBe(
      "Went out of sight",
    );
    // Fog one step nearer is in its walk...
    const closer = post(false);
    closer.board.tiles[5]![8]!.visibility = "fogged";
    expect(seenActionSummary({ post: closer, events: [left] }, pre)?.verb).toBe(
      "Went out of sight",
    );
    // ...unless the way there is sea, which no soldier walks.
    const walled = post(false, (x) => (x >= 7 ? "sea" : "plain"));
    walled.board.tiles[5]![8]!.visibility = "fogged";
    expect(seenActionSummary({ post: walled, events: [left] }, pre)).toEqual(loaded);
  });

  it("says an enemy transport in sight that unloads where it stands", () => {
    const apc = enemy("apc", [8, 10], 10);
    const infantry = enemy("infantry", [8, 11], 10);
    const appeared = {
      type: "unit-appeared",
      unit: infantry,
      position: [8, 11],
    } as unknown as ObservedEvent;
    const post = (reach: number) =>
      ({
        units: [apc, infantry],
        board: {
          tiles: Array.from({ length: 16 }, (_, y) =>
            Array.from({ length: 16 }, (_, x) => ({
              terrain: "plain",
              visibility: Math.abs(x - 8) + Math.abs(y - 11) <= reach ? "visible" : "fogged",
            })),
          ),
        },
        players: [],
      }) as unknown as Observation;
    expect(seenActionSummary({ post: post(4), events: [appeared] }, board([apc]))).toEqual({
      unit: "apc",
      verb: "Unloaded",
      object: "Infantry",
      tile: { x: 8, y: 11 },
    });
    // Or been built on its army's base.
    const built = post(4);
    Object.assign(built.board.tiles[11]![8]!, { terrain: "base", owner: "p2" });
    expect(seenActionSummary({ post: built, events: [appeared] }, board([apc]))?.verb).toBe(
      "Came into sight",
    );
    // It might as well have walked out of the fog beside the transport.
    expect(seenActionSummary({ post: post(3), events: [appeared] }, board([apc]))).toEqual({
      unit: "infantry",
      verb: "Came into sight",
      tile: { x: 8, y: 11 },
    });
  });

  it("says nothing of an action it was not shown", () => {
    expect(seenActionSummary(seen([]))).toBeNull();
  });
});

/** An enemy unit, shown at `hp` from 1 to 10 or with its health hidden. */
function enemy(kind: ObservedUnit["kind"], position: [number, number], hp: number | "hidden") {
  return {
    ...unit(0, kind, position),
    ref: { type: "enemy", position },
    owner: "p2",
    hp: hp === "hidden" ? hp : { displayed: hp },
  } as unknown as ObservedUnit;
}

function board(units: ObservedUnit[], tiles: string[][] = []): Observation {
  return {
    units,
    board: { tiles: tiles.map((row) => row.map((terrain) => ({ terrain }))) },
  } as unknown as Observation;
}

describe("what an action came to, as a seat was shown it", () => {
  const combat: ObservedEvent = {
    type: "combat-engaged",
    attacker: { type: "friendly", unit: 7 },
    defender: { type: "enemy", position: [6, 5] },
  };

  it("counts what an attack took off each side from the board before it", () => {
    const pre = board([{ ...unit(7, "tank", [4, 5]), hp: 100 }, enemy("infantry", [6, 5], 10)]);
    const post = board([{ ...unit(7, "tank", [5, 5]), hp: 81 }, enemy("infantry", [6, 5], 4)]);
    expect(seenActionOutcome({ post, events: [moved(7, [4, 5], [5, 5]), combat] }, pre)).toEqual({
      type: "attack",
      tile: { x: 6, y: 5 },
      attacker: { kind: "tank", isOwn: true, before: 10, after: 9, isDestroyed: false },
      defender: {
        kind: "infantry",
        isOwn: false,
        owner: "p2",
        before: 10,
        after: 4,
        isDestroyed: false,
      },
    });
  });

  it("says a target destroyed, named from the board before it", () => {
    const pre = board([unit(7, "tank", [5, 5]), enemy("infantry", [6, 5], 3)]);
    const post = board([unit(7, "tank", [5, 5])]);
    const removed: ObservedEvent = {
      type: "unit-removed",
      unit: { type: "enemy", position: [6, 5] },
      reason: "combat",
    };
    const outcome = seenActionOutcome({ post, events: [combat, removed] }, pre);
    expect(outcome?.type === "attack" && outcome.defender).toEqual({
      kind: "infantry",
      isOwn: false,
      owner: "p2",
      before: 3,
      after: 0,
      isDestroyed: true,
    });
  });

  it("finds an enemy attacker where its move began, and keeps hidden health unknown", () => {
    const enemyMoved: ObservedEvent = {
      type: "unit-moved",
      unit: { type: "enemy", position: [3, 3] },
      from: [1, 3],
      to: [3, 3],
      path: [],
    };
    const fire: ObservedEvent = {
      type: "combat-engaged",
      attacker: { type: "enemy", position: [3, 3] },
      defender: { type: "friendly", unit: 2 },
    };
    const pre = board([enemy("tank", [1, 3], "hidden"), unit(2, "infantry", [4, 3])]);
    const post = board([
      enemy("tank", [3, 3], "hidden"),
      { ...unit(2, "infantry", [4, 3]), hp: 45 },
    ]);
    const outcome = seenActionOutcome({ post, events: [enemyMoved, fire] }, pre);
    expect(outcome?.type === "attack" && outcome.attacker).toEqual({
      kind: "tank",
      isOwn: false,
      owner: "p2",
      before: null,
      after: null,
      isDestroyed: false,
    });
    expect(outcome?.type === "attack" && outcome.defender.after).toBe(5);
  });

  it("says an attacker the reply destroyed", () => {
    const pre = board([{ ...unit(7, "infantry", [5, 5]), hp: 20 }, enemy("tank", [6, 5], 10)]);
    const post = board([enemy("tank", [6, 5], 10)]);
    const fell: ObservedEvent = {
      type: "unit-removed",
      unit: { type: "friendly", unit: 7 },
      reason: "combat-counter",
    };
    const outcome = seenActionOutcome({ post, events: [combat, fell] }, pre);
    expect(outcome?.type === "attack" && outcome.attacker).toEqual({
      kind: "infantry",
      isOwn: true,
      before: 2,
      after: 0,
      isDestroyed: true,
    });
  });

  describe("an enemy that moves to fire and falls to the reply", () => {
    // The enemy left (1, 3) for (3, 3) and fired on the seat's infantry. It
    // never stood at (3, 3) after the action, so the seat was told only that
    // it left its first tile, and, where that tile is in sight, that it was
    // removed there.
    const left: ObservedEvent = {
      type: "unit-disappeared",
      unit: { type: "enemy", position: [1, 3] },
      position: [1, 3],
    };
    const fire: ObservedEvent = {
      type: "combat-engaged",
      attacker: { type: "enemy", position: [3, 3] },
      defender: { type: "friendly", unit: 2 },
    };
    const removed: ObservedEvent = {
      type: "unit-removed",
      unit: { type: "enemy", position: [1, 3] },
      reason: "combat-counter",
    };
    const pre = board([enemy("recon", [1, 3], 1), unit(2, "infantry", [4, 3])]);
    const post = {
      ...board([{ ...unit(2, "infantry", [4, 3]), hp: 85 }]),
      board: {
        tiles: [0, 1, 2, 3].map(() =>
          [0, 1, 2, 3, 4].map(() => ({ terrain: "plain", visibility: "visible" })),
        ),
      },
    } as unknown as Observation;
    const fallen = {
      kind: "recon",
      isOwn: false,
      owner: "p2",
      before: 1,
      after: 0,
      isDestroyed: true,
    };

    it("names it from where it began and says it destroyed", () => {
      const outcome = seenActionOutcome({ post, events: [left, fire, removed] }, pre);
      expect(outcome?.type === "attack" && outcome.attacker).toEqual(fallen);
      expect(outcome?.type === "attack" && outcome.defender.after).toBe(9);
    });

    it("says it destroyed when only its leaving was seen", () => {
      const outcome = seenActionOutcome({ post, events: [left, fire] }, pre);
      expect(outcome?.type === "attack" && outcome.attacker).toEqual(fallen);
    });

    it("finds where it began from its removal alone", () => {
      const outcome = seenActionOutcome({ post, events: [fire, removed] }, pre);
      expect(outcome?.type === "attack" && outcome.attacker).toEqual(fallen);
    });

    it("does not take a hidden attacker that left sight for destroyed", () => {
      const hidden = { ...enemy("stealth", [1, 3], 10), concealment: "hidden" } as ObservedUnit;
      const outcome = seenActionOutcome(
        { post, events: [left, fire] },
        board([hidden, unit(2, "infantry", [4, 3])]),
      );
      expect(outcome?.type === "attack" && outcome.attacker).toMatchObject({
        kind: "stealth",
        after: null,
        isDestroyed: false,
      });
    });

    it("does not take an attacker that left sight for destroyed with no board from before", () => {
      const outcome = seenActionOutcome({ post, events: [left, fire] }, null);
      expect(outcome?.type === "attack" && outcome.attacker).toMatchObject({
        isDestroyed: false,
      });
    });
  });

  it("says how far a capture has got, and the property it took", () => {
    const capture = {
      type: "tile-changed",
      position: [1, 0],
      tile: { terrain: "city", capture_points: 10 },
      reason: "capture-changed",
    } as unknown as ObservedEvent;
    const post = board([unit(1, "infantry", [1, 0])]);
    expect(seenActionOutcome({ post, events: [moved(1, [0, 0], [1, 0]), capture] }, null)).toEqual({
      type: "capture",
      tile: { x: 1, y: 0 },
      terrain: "city",
      left: 10,
      isFirst: true,
    });
    const taken = {
      type: "tile-changed",
      position: [1, 0],
      tile: { terrain: "city" },
      reason: "tile-owner-changed",
    } as unknown as ObservedEvent;
    const pre = board([], [["plain", "hq"]]);
    expect(seenActionOutcome({ post, events: [moved(1, [1, 0], [1, 0]), taken] }, pre)).toEqual({
      type: "capture",
      tile: { x: 1, y: 0 },
      terrain: "hq",
      left: null,
      isFirst: true,
    });
  });
});

describe("an attack whose defender's commander fired first", () => {
  // The seat's Mech at (5, 5) attacked a Tank at (6, 5) under a power that
  // fires its counter first. The engagement names the Mech, which attacked,
  // and says the Tank fired first; the Tank's ammo and the Mech's damage come
  // before the Mech's shot, caused by the counter.
  const fire: ObservedEvent = {
    type: "combat-engaged",
    attacker: { type: "friendly", unit: 7 },
    defender: { type: "enemy", position: [6, 5] },
    counter_first: true,
  };
  const tankFired = {
    type: "unit-changed",
    unit: { type: "enemy", position: [6, 5] },
    state: enemy("tank", [6, 5], "hidden"),
    reason: "combat-counter",
  } as unknown as ObservedEvent;
  const pre = board([{ ...unit(7, "mech", [5, 5]), hp: 100 }, enemy("tank", [6, 5], "hidden")]);

  it("names the attacker, not the first to fire", () => {
    const post = board([{ ...unit(7, "mech", [5, 5]), hp: 40 }, enemy("tank", [6, 5], "hidden")]);
    const hit = {
      type: "unit-changed",
      unit: { type: "friendly", unit: 7 },
      state: { ...unit(7, "mech", [5, 5]), hp: 40 },
      reason: "combat-counter",
    } as unknown as ObservedEvent;
    const action = { post, events: [tankFired, fire, hit] };
    expect(seenActionSummary(action, pre)).toEqual({
      unit: "mech",
      verb: "Attacked",
      object: "Tank",
      tile: { x: 6, y: 5 },
    });
    expect(seenActionOutcome(action, pre)).toEqual({
      type: "attack",
      tile: { x: 6, y: 5 },
      attacker: { kind: "mech", isOwn: true, before: 10, after: 4, isDestroyed: false },
      defender: {
        kind: "tank",
        isOwn: false,
        owner: "p2",
        before: null,
        after: null,
        isDestroyed: false,
      },
    });
  });

  it("says an attacker the counter fired first destroyed lost to its target", () => {
    const post = board([enemy("tank", [6, 5], "hidden")]);
    const fell: ObservedEvent = {
      type: "unit-removed",
      unit: { type: "friendly", unit: 7 },
      reason: "combat-counter",
    };
    const action = { post, events: [tankFired, fire, fell] };
    expect(seenActionSummary(action, pre)).toEqual({
      unit: "mech",
      verb: "Lost to",
      object: "Tank",
      tile: { x: 6, y: 5 },
    });
    const outcome = seenActionOutcome(action, pre);
    expect(outcome?.type === "attack" && outcome.attacker).toEqual({
      kind: "mech",
      isOwn: true,
      before: 10,
      after: 0,
      isDestroyed: true,
    });
    expect(outcome?.type === "attack" && outcome.defender.isDestroyed).toBe(false);
  });

  it("names the attacker to the seat that was attacked, as normal fire does", () => {
    // The same exchange, to the Tank's seat: the Mech is the enemy.
    const attacked: ObservedEvent = {
      type: "combat-engaged",
      attacker: { type: "enemy", position: [5, 5] },
      defender: { type: "friendly", unit: 3 },
      counter_first: true,
    };
    const ownFired = {
      type: "unit-changed",
      unit: { type: "friendly", unit: 3 },
      state: unit(3, "tank", [6, 5]),
      reason: "combat-counter",
    } as unknown as ObservedEvent;
    const seatPre = board([enemy("mech", [5, 5], 10), unit(3, "tank", [6, 5])]);
    const hurt = board([enemy("mech", [5, 5], 4), { ...unit(3, "tank", [6, 5]), hp: 90 }]);
    expect(seenActionSummary({ post: hurt, events: [ownFired, attacked] }, seatPre)).toEqual({
      unit: "mech",
      verb: "Attacked",
      object: "your Tank",
      tile: { x: 6, y: 5 },
    });
    const removed: ObservedEvent = {
      type: "unit-removed",
      unit: { type: "enemy", position: [5, 5] },
      reason: "combat-counter",
    };
    const kept = board([unit(3, "tank", [6, 5])]);
    const action = { post: kept, events: [ownFired, attacked, removed] };
    expect(seenActionSummary(action, seatPre)).toEqual({
      unit: "mech",
      verb: "Lost to",
      object: "your Tank",
      tile: { x: 6, y: 5 },
    });
    const outcome = seenActionOutcome(action, seatPre);
    expect(outcome?.type === "attack" && outcome.attacker.isDestroyed).toBe(true);
    expect(outcome?.type === "attack" && outcome.defender).toEqual({
      kind: "tank",
      isOwn: true,
      before: 10,
      after: 10,
      isDestroyed: false,
    });
  });

  describe("under fog, an enemy that moved to attack and fell to the counter", () => {
    // An enemy Recon left (1, 3) for (3, 3) to attack the seat's Tank at
    // (4, 3), which fired first and destroyed it. The seat saw it leave its
    // first tile and be removed there, and the engagement names it where it
    // attacked from.
    const left: ObservedEvent = {
      type: "unit-disappeared",
      unit: { type: "enemy", position: [1, 3] },
      position: [1, 3],
    };
    const ownFired = {
      type: "unit-changed",
      unit: { type: "friendly", unit: 2 },
      state: unit(2, "tank", [4, 3]),
      reason: "combat-counter",
    } as unknown as ObservedEvent;
    const attacked: ObservedEvent = {
      type: "combat-engaged",
      attacker: { type: "enemy", position: [3, 3] },
      defender: { type: "friendly", unit: 2 },
      counter_first: true,
    };
    const removed: ObservedEvent = {
      type: "unit-removed",
      unit: { type: "enemy", position: [1, 3] },
      reason: "combat-counter",
    };
    const fogPre = board([enemy("recon", [1, 3], 3), unit(2, "tank", [4, 3])]);
    const fogPost = board([unit(2, "tank", [4, 3])]);

    it("says the attacker lost to the seat's unit", () => {
      const action = { post: fogPost, events: [left, ownFired, attacked, removed] };
      expect(seenActionSummary(action, fogPre)).toEqual({
        unit: "recon",
        verb: "Lost to",
        object: "your Tank",
        tile: { x: 4, y: 3 },
      });
      const outcome = seenActionOutcome(action, fogPre);
      expect(outcome?.type === "attack" && outcome.attacker).toEqual({
        kind: "recon",
        isOwn: false,
        owner: "p2",
        before: 3,
        after: 0,
        isDestroyed: true,
      });
      expect(outcome?.type === "attack" && outcome.defender.isDestroyed).toBe(false);
    });

    it("says nothing to a seat that saw only the defender fire", () => {
      // A third seat sees the Tank spend its ammo and nothing of the Recon,
      // so it is not told of the engagement.
      const spent = {
        type: "unit-changed",
        unit: { type: "enemy", position: [4, 3] },
        state: enemy("tank", [4, 3], "hidden"),
        reason: "combat-counter",
      } as unknown as ObservedEvent;
      const action = { post: board([enemy("tank", [4, 3], "hidden")]), events: [spent] };
      expect(seenActionSummary(action, board([enemy("tank", [4, 3], "hidden")]))).toBeNull();
      expect(seenActionOutcome(action, null)).toBeNull();
    });
  });
});

describe("a power used", () => {
  it.each([
    ["cop", "Double Time", "cop"],
    ["scop", "Victory March", "scop"],
    // One already spent as the board was read has no name to give.
    ["none", null, null],
  ])("is named as the commander on turn names it: %s", (type, name, level) => {
    const post = {
      units: [],
      turn: { active_player: "p1" },
      players: [
        { id: "p0", commanders: [{ id: "andy" }], power_state: { type: "cop", commander_slot: 0 } },
        { id: "p1", commanders: [{ id: "sami" }], power_state: { type, commander_slot: 0 } },
      ],
    } as unknown as Observation;
    const events: ObservedEvent[] = [{ type: "public-event", kind: "power-activated" }];
    expect(seenLogLine({ post, events })).toEqual({ kind: "usedPower", name, level });
  });
});

describe("a seat leaving the match", () => {
  const STATUS: ObservedEvent = { type: "public-event", kind: "player-status-changed" };
  const seats = (...statuses: string[]) =>
    ({
      units: [],
      players: statuses.map((status, index) => ({ id: `p${index}`, status })),
    }) as unknown as Observation;
  const leaves = (post: Observation, pre: Observation | null, events = [STATUS]) =>
    seenLogLine({ post, events }, pre);

  it("is said, on its own turn, off it, and as it ends the match", () => {
    const before = seats("active", "active", "active");
    const turn: ObservedEvent = { type: "public-event", kind: "turn-selected" };
    expect(leaves(seats("active", "resigned", "active"), before)).toEqual({ kind: "resigned" });
    expect(leaves(seats("resigned", "active", "active"), before, [STATUS, turn])).toEqual({
      kind: "resigned",
    });
    expect(leaves(seats("timed-out", "active", "active"), before, [STATUS, turn])).toEqual({
      kind: "timedOut",
    });
  });

  it("is told from the seats that had left before", () => {
    const before = seats("resigned", "active", "active");
    expect(leaves(seats("resigned", "timed-out", "active"), before)).toEqual({ kind: "timedOut" });
    // With no board before, only a lone seat gone is known to be this one.
    expect(leaves(seats("active", "resigned"), null)).toEqual({ kind: "resigned" });
    expect(leaves(seats("resigned", "timed-out", "active"), null)).toBeNull();
  });

  it("is not said of a seat the action itself took out", () => {
    const before = seats("active", "active");
    expect(leaves(seats("active", "eliminated"), before)).toBeNull();
  });
});
