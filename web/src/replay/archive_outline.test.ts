import { describe, expect, it } from "vitest";
import { dayStarts, type LogBoundary } from "#/matches/components/turn_log.ts";
import { shown } from "../../test/log_words.ts";
import * as archive from "./archive_outline.ts";

/**
 * An outline with each action's line as the log shows it, so these tests pin
 * the words a viewer reads, made where the page makes them.
 */
function inWords(outline: LogBoundary[] | null) {
  return outline?.map((boundary) => ({ ...boundary, summary: shown(boundary.summary) })) ?? null;
}

const awbrnOutline = (value: unknown) => inWords(archive.awbrnOutline(value));
const readArchiveOutline = async (bytes: Uint8Array) =>
  inWords(await archive.readArchiveOutline(bytes));

const setup = { players: [{ coId: 1 }, { coId: 1 }] };
const build = (player: number) => ({
  player,
  command: { type: "build", position: { x: 2, y: 3 }, unit_type: "infantry" },
});
const end = (player: number) => ({ player, command: { type: "endTurn" } });

describe("archive outline", () => {
  it("turns the day over when the turn passes back to the first seat", () => {
    const outline = awbrnOutline({
      setup,
      actions: [build(0), end(0), build(1), end(1), build(0)],
    });
    expect(outline?.map((boundary) => [boundary.day, boundary.actingSlot])).toEqual([
      [1, null],
      [1, 0],
      [1, 0],
      [1, 1],
      [2, 1],
      [2, 0],
    ]);
    expect(outline?.[1]?.summary).toEqual({
      unit: "infantry",
      verb: "Built",
      tile: { x: 2, y: 3 },
    });
  });

  it("reads an attack, moved or not, and places it on its target", () => {
    const outline = awbrnOutline({
      setup,
      actions: [
        {
          player: 0,
          command: {
            type: "moveUnit",
            unit_id: 1,
            path: [{ x: 4, y: 4 }],
            action: { type: "attack", target: { x: 5, y: 4 } },
          },
        },
        {
          player: 0,
          command: {
            type: "moveUnit",
            unit_id: 2,
            path: [
              { x: 1, y: 1 },
              { x: 1, y: 2 },
            ],
            action: { type: "wait" },
          },
        },
        {
          player: 0,
          command: {
            type: "moveUnit",
            unit_id: 3,
            path: [
              { x: 8, y: 8 },
              { x: 8, y: 9 },
              { x: 9, y: 9 },
            ],
            action: { type: "attack", target: { x: 9, y: 10 } },
          },
        },
      ],
    });
    expect(outline?.slice(1).map((boundary) => boundary.summary?.verb)).toEqual([
      "Attacked",
      "Moved",
      "Attacked",
    ]);
    expect(outline?.[1]?.summary?.tile).toEqual({ x: 5, y: 4 });
    expect(outline?.[2]?.summary?.tile).toEqual({ x: 1, y: 2 });
    // A unit that moved to fire is placed on its target, not where it stopped.
    expect(outline?.[3]?.summary?.tile).toEqual({ x: 9, y: 10 });
  });

  it("refuses an archive it does not recognize", () => {
    expect(awbrnOutline({ version: 1 })).toBeNull();
    expect(awbrnOutline({ setup, actions: [{ command: {} }] })).toBeNull();
  });

  it("does not name a unit for one that stood on its tile before", () => {
    const outline = awbrnOutline({
      setup,
      actions: [
        build(0),
        {
          player: 0,
          command: {
            type: "moveUnit",
            unit_id: 1,
            path: [
              { x: 2, y: 3 },
              { x: 2, y: 4 },
            ],
            action: { type: "wait" },
          },
        },
        // The Infantry is shot, and may be gone.
        {
          player: 1,
          command: {
            type: "moveUnit",
            unit_id: 2,
            path: [{ x: 3, y: 4 }],
            action: { type: "attack", target: { x: 2, y: 4 } },
          },
        },
        // A unit the archive never built walks onto its tile.
        {
          player: 1,
          command: {
            type: "moveUnit",
            unit_id: 3,
            path: [
              { x: 2, y: 5 },
              { x: 2, y: 4 },
            ],
            action: { type: "wait" },
          },
        },
        {
          player: 0,
          command: {
            type: "moveUnit",
            unit_id: 4,
            path: [{ x: 1, y: 4 }],
            action: { type: "attack", target: { x: 2, y: 4 } },
          },
        },
      ],
    });
    expect(outline?.[3]?.summary?.object).toBe("Infantry");
    expect(outline?.[5]?.summary).toEqual({
      unit: null,
      verb: "Attacked",
      tile: { x: 2, y: 4 },
    });
  });

  it("reads every action of an AWBW archive under the turn it was taken in", async () => {
    const unit = { global: { units_id: 5, units_name: "Md.Tank", units_x: 7, units_y: 8 } };
    const fire = {
      action: "Fire",
      Move: [],
      Fire: {
        combatInfoVision: {
          global: {
            hasVision: true,
            combatInfo: {
              attacker: { units_id: 9, units_hit_points: 10, units_x: 7, units_y: 9 },
              defender: { units_id: 5, units_hit_points: 0, units_x: 7, units_y: 8 },
            },
          },
        },
      },
    };
    const log = [
      turn(11, 1, [
        {
          action: "Move",
          unit,
          paths: {
            global: [
              { x: 7, y: 7 },
              { x: 7, y: 8 },
            ],
          },
        },
        { action: "End", note: 's:9:"x";' },
      ]),
      turn(22, 1, [fire, { action: "End" }]),
      turn(11, 2, [{ action: "Power", powerName: "Forced March" }]),
    ].join("\n");
    const outline = await readArchiveOutline(await storedZip("a1234", await gzip(log)));
    expect(outline?.map((boundary) => [boundary.day, boundary.actingSlot])).toEqual([
      [1, null],
      [1, 11],
      [1, 11],
      [1, 22],
      [2, 22],
      [2, 11],
    ]);
    expect(outline?.map((boundary) => boundary.summary?.verb)).toEqual([
      undefined,
      "Moved",
      "Ended turn",
      "Destroyed",
      "Ended turn",
      "Used",
    ]);
    expect(outline?.[1]?.summary).toEqual({ unit: "md-tank", verb: "Moved", tile: { x: 7, y: 8 } });
    // The target is named by the id an earlier action named it by, and placed where it stood.
    expect(outline?.[3]?.summary).toEqual({
      unit: null,
      verb: "Destroyed",
      object: "MD Tank",
      tile: { x: 7, y: 8 },
    });
    expect(outline?.[5]?.summary?.object).toBe("Forced March");
    expect(dayStarts(outline!)).toEqual([4]);
  });

  it("places an AWBW capture made without a move on its building, and says when it is done", async () => {
    const building = (capture: number) => ({
      buildings_x: 3,
      buildings_y: 5,
      buildings_capture: capture,
      terrain_name: "Neutral City",
    });
    const log = turn(11, 1, [
      { action: "Capt", Move: [], Capt: { buildingInfo: building(10) } },
      { action: "Capt", Move: [], Capt: { buildingInfo: building(20) } },
      // A capture that ends the match leaves the count at zero.
      { action: "Capt", Move: [], Capt: { buildingInfo: building(0) } },
    ]);
    const outline = await readArchiveOutline(await storedZip("a1234", await gzip(log)));
    expect(outline?.[1]?.summary).toEqual({
      unit: null,
      verb: "Began capturing",
      object: "City",
      tile: { x: 3, y: 5 },
    });
    expect(outline?.[2]?.summary?.verb).toBe("Captured");
    expect(outline?.[3]?.summary?.verb).toBe("Captured");
  });

  it("says a wait in place in both kinds of archive", async () => {
    const awbrn = awbrnOutline({
      setup,
      actions: [
        build(0),
        {
          player: 0,
          command: {
            type: "moveUnit",
            unit_id: 1,
            path: [{ x: 2, y: 3 }],
            action: { type: "wait" },
          },
        },
      ],
    });
    expect(awbrn?.[2]?.summary).toEqual({ unit: "infantry", verb: "Waited", tile: { x: 2, y: 3 } });
    const unit = { global: { units_id: 5, units_name: "Tank", units_x: 7, units_y: 8 } };
    const log = turn(11, 1, [{ action: "Move", unit, paths: { global: [{ x: 7, y: 8 }] } }]);
    const outline = await readArchiveOutline(await storedZip("a1234", await gzip(log)));
    expect(outline?.[1]?.summary).toEqual({ unit: "tank", verb: "Waited", tile: { x: 7, y: 8 } });
  });

  it("knows the units an AWBRN match started with", () => {
    const attack = {
      type: "moveUnit",
      unit_id: 1,
      path: [{ x: 4, y: 4 }],
      action: { type: "attack", target: { x: 5, y: 4 } },
    };
    const map = {
      units: [
        { position: [4, 4], unit: "tank", faction: "os", hp: 10 },
        { position: [5, 4], unit: "recon", faction: "bm", hp: 7 },
      ],
    };
    const outline = awbrnOutline({
      setup: { ...setup, map },
      actions: [{ player: 0, command: attack }],
    });
    expect(outline?.[1]?.summary).toMatchObject({ unit: "tank", object: "Recon" });
  });

  it("says when an AWBRN capture began, went on and finished, from the unit's health", () => {
    const step = (x: number, y: number, to = { x, y }, unitId = 1) => ({
      player: 0,
      command: {
        type: "moveUnit",
        unit_id: unitId,
        path: x === to.x && y === to.y ? [{ x, y }] : [{ x, y }, to],
        action: { type: "capture" },
      },
    });
    const outline = awbrnOutline({
      setup,
      actions: [build(0), step(2, 3, { x: 3, y: 3 }), end(0), end(1), step(3, 3)],
    });
    expect(outline?.[2]?.summary?.verb).toBe("Began capturing");
    expect(outline?.[2]?.summary?.unit).toBe("infantry");
    expect(outline?.[5]?.summary?.verb).toBe("Captured");
    // A unit that may have been hurt is not taken to have finished.
    const hurt = awbrnOutline({
      setup,
      actions: [
        build(0),
        {
          player: 1,
          command: {
            type: "moveUnit",
            unit_id: 9,
            path: [{ x: 2, y: 4 }],
            action: { type: "attack", target: { x: 2, y: 3 } },
          },
        },
        step(2, 3),
        step(2, 3),
      ],
    });
    expect(hurt?.slice(2).map((boundary) => boundary.summary?.verb)).toEqual([
      "Attacked",
      "Began capturing",
      "Kept capturing",
    ]);
    expect(hurt?.[2]?.summary?.object).toBe("Infantry");
    // A unit that takes over a property another left half taken starts again.
    const replaced = awbrnOutline({
      setup,
      actions: [
        build(0),
        step(2, 3),
        { player: 0, command: { type: "deleteUnit", unit_id: 1 } },
        build(0),
        step(2, 3, undefined, 2),
      ],
    });
    expect(replaced?.slice(2).map((boundary) => boundary.summary?.verb)).toEqual([
      "Began capturing",
      "Deleted",
      "Built",
      "Began capturing",
    ]);
  });

  it("names both sides of an AWBW fire from the first viewer shown both", async () => {
    const target = { global: { units_id: 5, units_name: "Tank", units_x: 7, units_y: 8 } };
    const shooter = { global: { units_id: 9, units_name: "Recon", units_x: 7, units_y: 9 } };
    const side = (id: number, hp: number, y: number) => ({
      units_id: id,
      units_hit_points: hp,
      units_x: 7,
      units_y: y,
    });
    const fire = (attackerHp: number, defenderHp: number) => ({
      action: "Fire",
      Move: [],
      Fire: {
        combatInfoVision: {
          global: { hasVision: false, combatInfo: { attacker: "?", defender: "?" } },
          "3": {
            hasVision: true,
            combatInfo: { attacker: side(9, attackerHp, 9), defender: side(5, defenderHp, 8) },
          },
        },
      },
    });
    const log = turn(11, 1, [
      { action: "Move", unit: target, paths: { global: [{ x: 7, y: 8 }] } },
      { action: "Move", unit: shooter, paths: { global: [{ x: 7, y: 9 }] } },
      fire(10, 6),
      fire(0, 6),
    ]);
    const outline = await readArchiveOutline(await storedZip("a1234", await gzip(log)));
    expect(outline?.[3]?.summary).toEqual({
      unit: "recon",
      verb: "Attacked",
      object: "Tank",
      tile: { x: 7, y: 8 },
    });
    expect(outline?.[4]?.summary?.verb).toBe("Lost to");
  });

  it("says each other AWBW action, naming the units it acts on", async () => {
    const unit = (id: number, name: string, x: number, y: number) => ({
      global: { units_id: id, units_name: name, units_x: x, units_y: y },
    });
    const moved = (id: number, name: string, x: number, y: number) => ({
      action: "Move",
      unit: unit(id, name, x, y),
      paths: { global: [{ x, y }] },
    });
    const log = turn(11, 1, [
      moved(1, "APC", 4, 4),
      moved(2, "Infantry", 5, 4),
      moved(3, "Black Boat", 9, 9),
      moved(4, "Sub", 12, 12),
      {
        action: "Load",
        Move: { unit: unit(2, "Infantry", 4, 4) },
        Load: { loaded: { global: 2 }, transport: { global: 1 } },
      },
      { action: "Unload", unit: unit(2, "Infantry", 4, 5), transportID: 1 },
      {
        action: "Join",
        Move: { unit: unit(5, "Infantry", 4, 5) },
        Join: { unit: unit(2, "Infantry", 4, 5) },
      },
      {
        action: "Repair",
        Move: [],
        Repair: {
          unit: { global: 3 },
          repaired: { global: { units_id: 2, units_hit_points: 10 } },
        },
      },
      { action: "Supply", Move: { unit: unit(1, "APC", 4, 4) }, Supply: { unit: { global: 1 } } },
      { action: "Hide", Move: { unit: unit(4, "Sub", 12, 12) }, Hide: { unit: { global: 4 } } },
      { action: "Unhide", Move: { unit: unit(4, "Sub", 12, 12) }, Unhide: {} },
      { action: "Delete", Delete: { unitId: { global: 3 } } },
      {
        action: "Launch",
        Move: { unit: unit(2, "Infantry", 3, 3) },
        Launch: { siloX: 3, siloY: 3, targetX: 7, targetY: 2 },
      },
      {
        action: "AttackSeam",
        Move: [],
        AttackSeam: {
          unit: { global: { combatInfo: { units_id: 1, units_x: 14, units_y: 10 } } },
          buildings_hit_points: 55,
          seamX: 16,
          seamY: 10,
        },
      },
      {
        action: "AttackSeam",
        Move: [],
        AttackSeam: {
          unit: { global: { combatInfo: { units_id: 1, units_x: 14, units_y: 10 } } },
          buildings_hit_points: 0,
          seamX: 16,
          seamY: 10,
        },
      },
    ]);
    const outline = await readArchiveOutline(await storedZip("a1234", await gzip(log)));
    expect(outline?.slice(5).map((boundary) => boundary.summary)).toEqual([
      { unit: "infantry", verb: "Loaded into", object: "APC", tile: { x: 4, y: 4 } },
      { unit: "apc", verb: "Unloaded", object: "Infantry", tile: { x: 4, y: 5 } },
      { unit: "infantry", verb: "Joined", object: "Infantry", tile: { x: 4, y: 5 } },
      { unit: "black-boat", verb: "Repaired", object: "Infantry", tile: null },
      { unit: "apc", verb: "Resupplied units", tile: { x: 4, y: 4 } },
      { unit: "sub", verb: "Dived", tile: { x: 12, y: 12 } },
      { unit: "sub", verb: "Surfaced", tile: { x: 12, y: 12 } },
      { unit: null, verb: "Deleted", object: "Black Boat", tile: null },
      { unit: "infantry", verb: "Launched", object: "a missile", tile: { x: 7, y: 2 } },
      { unit: "apc", verb: "Attacked", object: "Pipe Seam", tile: { x: 16, y: 10 } },
      { unit: "apc", verb: "Destroyed", object: "Pipe Seam", tile: { x: 16, y: 10 } },
    ]);
  });
});

/** One AWBW turn line: the player, the day and the actions taken. */
function turn(player: number, day: number, actions: object[]): string {
  const action = (json: object) => {
    const text = JSON.stringify(json);
    return `s:${new TextEncoder().encode(text).length}:"${text}";`;
  };
  return `p:${player};d:${day};a:a:3:{i:0;i:${player};i:1;i:${day};i:2;a:${actions.length}:{${actions
    .map((each, index) => `i:${index};${action(each)}`)
    .join("")}}}`;
}

async function gzip(text: string): Promise<Uint8Array> {
  const stream = new Blob([text]).stream().pipeThrough(new CompressionStream("gzip"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

/** A one-entry .zip that stores its file as is. */
async function storedZip(name: string, content: Uint8Array): Promise<Uint8Array> {
  const nameBytes = new TextEncoder().encode(name);
  const local = new DataView(new ArrayBuffer(30));
  local.setUint32(0, 0x04034b50, true);
  local.setUint32(18, content.length, true);
  local.setUint32(22, content.length, true);
  local.setUint16(26, nameBytes.length, true);
  const localSize = 30 + nameBytes.length + content.length;
  const central = new DataView(new ArrayBuffer(46));
  central.setUint32(0, 0x02014b50, true);
  central.setUint32(20, content.length, true);
  central.setUint32(24, content.length, true);
  central.setUint16(28, nameBytes.length, true);
  central.setUint32(42, 0, true);
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true);
  end.setUint16(8, 1, true);
  end.setUint16(10, 1, true);
  end.setUint32(12, 46 + nameBytes.length, true);
  end.setUint32(16, localSize, true);
  return new Uint8Array(
    await new Blob([
      local.buffer,
      nameBytes,
      content as BlobPart,
      central.buffer,
      nameBytes,
      end.buffer,
    ]).arrayBuffer(),
  );
}
