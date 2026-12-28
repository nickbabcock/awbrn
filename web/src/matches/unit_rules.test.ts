import { describe, expect, it } from "vitest";
import beachNation from "../../../assets/maps/73021.json";
import normandie from "../../../assets/maps/67073.json";
import { awbwMapDataSchema } from "#/awbw/schemas.ts";
import {
  importAwbwMapDocument,
  initSync,
  WasmMatch,
  WasmMatchReview,
} from "#/wasm/awbrn_server.js";
import serverWasmModule from "#/wasm/awbrn_server_bg.wasm";
import { fogSetup } from "../../test/match_host_fixture.ts";
import { defaultMatchClock, matchSettingsSchema } from "./schemas.ts";
import {
  canonicalUnits,
  labTiles,
  setLabUnit,
  setUnitBans,
  unitCatalog,
  unitLines,
  unitRules,
  unitRulesForMap,
} from "./unit_rules.ts";

initSync({ module: serverWasmModule });

/** A fixed seed, so every run rolls the same. */
const SEED_ONE = "0000000000000001".repeat(2);

const settings = { fogEnabled: false, startingFunds: 0, clock: defaultMatchClock };

describe("unit settings", () => {
  it("stores each list once, in the build list's order", () => {
    const parsed = matchSettingsSchema.parse({
      ...settings,
      unitBans: ["stealth", "piperunner", "stealth"],
      labUnits: ["carrier", "neo-tank"],
    });
    expect(parsed.unitBans).toEqual(["piperunner", "stealth"]);
    expect(parsed.labUnits).toEqual(["neo-tank", "carrier"]);
  });

  it("refuses a kind the ruleset does not have", () => {
    expect(matchSettingsSchema.safeParse({ ...settings, unitBans: ["zeppelin"] }).success).toBe(
      false,
    );
  });

  it("refuses a kind that is both banned and a Lab unit", () => {
    expect(
      matchSettingsSchema.safeParse({ ...settings, unitBans: ["tank"], labUnits: ["tank"] })
        .success,
    ).toBe(false);
  });

  it("allows every kind banned", () => {
    const every = unitCatalog.map((entry) => entry.kind);
    expect(matchSettingsSchema.parse({ ...settings, unitBans: every }).unitBans).toEqual(every);
  });

  it("keeps a kind off the Lab list or out of All's bans, never in both", () => {
    const lab = unitRules({ labUnits: ["tank"] }, 2);
    const banned = setUnitBans(lab, "all", ["tank"], true);
    expect(banned).toEqual(unitRules({ unitBans: ["tank"] }, 2));
    expect(setLabUnit(banned, "tank", true)).toEqual(lab);
  });

  it("lets one seat ban a Lab unit the others may still build", () => {
    const rules = setUnitBans(unitRules({ labUnits: ["tank"] }, 2), [1], ["tank"], true);
    expect(rules).toEqual(unitRules({ labUnits: ["tank"], seatUnitBans: [[], ["tank"]] }, 2));
  });

  it("stores what every seat bans once, for All, and not as a Lab unit", () => {
    expect(
      canonicalUnits({ labUnits: ["tank"], seatUnitBans: [["tank"], ["tank", "mech"]] }, 2),
    ).toEqual({ unitBans: ["tank"], seatUnitBans: [[], ["mech"]], labUnits: [] });
  });

  it("treats a ban each seat holds as a ban for All", () => {
    const banned = unitRules({ seatUnitBans: [["tank", "mech"], ["tank"]] }, 2);
    const listed = setLabUnit(banned, "tank", true);
    expect(listed).toEqual({ bans: { all: [], seats: [["mech"], []] }, labUnits: ["tank"] });
    const oneSeat = setUnitBans(listed, [0], ["tank"], true);
    expect(oneSeat.labUnits).toEqual(["tank"]);
    expect(setUnitBans(oneSeat, [1], ["tank"], true).labUnits).toEqual([]);
  });

  it("reads back a side's bans once, then what sets its seats apart", () => {
    const { bans } = unitRules(
      { seatUnitBans: [["bomber"], ["bomber", "tank"], ["tank"], ["tank"], []] },
      5,
    );
    expect(unitLines(bans, [1, 1, 2, 2, 2])).toEqual([
      { team: 1, slots: [0, 1], kinds: ["bomber"] },
      { team: 1, slots: [1], kinds: ["tank"] },
      { team: 2, slots: [2, 3], kinds: ["tank"] },
    ]);
  });

  it("bans the Lab units on a map with no Lab, and keeps them on one with a Lab", () => {
    const rules = unitRules(
      { unitBans: ["stealth"], seatUnitBans: [["bomber"], []], labUnits: ["neo-tank", "bomber"] },
      2,
    );
    expect(unitRulesForMap(rules, false)).toEqual(
      unitRules({ unitBans: ["neo-tank", "bomber", "stealth"] }, 2),
    );
    expect(unitRulesForMap(rules, true)).toBe(rules);
  });

  it("finds a map's Labs by tile, row by row", () => {
    const { document } = importAwbwMapDocument(awbwMapDataSchema.parse(beachNation));
    // Red Fire's Lab at (9, 13) and Brown Desert's at (13, 5), on a 23-wide map.
    expect(labTiles(document.terrain)).toEqual([5 * 23 + 13, 13 * 23 + 9]);
  });
});

describe("unit settings in the engine", () => {
  const { document } = importAwbwMapDocument(awbwMapDataSchema.parse(normandie));
  const start = (rules: { unitBans?: ("infantry" | "mech")[]; labUnits?: "mech"[] }) =>
    new WasmMatch({
      map: document,
      players: [
        { factionId: 4, team: null, startingFunds: 10_000, coId: 1 },
        { factionId: 8, team: null, startingFunds: 10_000, coId: 1 },
      ],
      fogEnabled: false,
      startingFunds: 10_000,
      rngSeed: SEED_ONE,
      ...rules,
    });
  // Yellow Comet's base in Normandie's corner.
  const build = (match: WasmMatch, unit: "infantry" | "mech") => () =>
    match.process_action(0, { type: "build", position: { x: 0, y: 2 }, unit_type: unit });

  it("refuses a banned kind and a Lab unit without a Lab", () => {
    const match = start({ unitBans: ["infantry"], labUnits: ["mech"] });
    expect(build(match, "infantry")).toThrow();
    expect(build(match, "mech")).toThrow();
  });

  it("builds a kind the match leaves alone", () => {
    expect(build(start({}), "infantry")).not.toThrow();
  });
});

describe("the boards a match sends", () => {
  // They travel as JSON, where a map would arrive empty.
  it("all carry each seat's own bans", () => {
    const setup = fogSetup(false, []);
    const players = setup.players.map((player, slot) =>
      slot === 0 ? { ...player, unitBans: ["tank" as const] } : player,
    );
    const banned = { ...setup, players };
    const game = new WasmMatch(banned);
    const review = new WasmMatchReview(banned, []);
    const arrival = review.seek(0, 0, 0)?.arrival;
    const boards = [
      game.playerGameState(0).observation,
      game.spectatorGameState().gameState?.observation,
      arrival?.kind === "jump" ? arrival.observation : null,
    ];
    game.free();
    review.free();
    for (const board of boards) {
      expect(JSON.parse(JSON.stringify(board)).settings.player_unit_bans).toEqual({ 0: ["tank"] });
    }
  });
});
