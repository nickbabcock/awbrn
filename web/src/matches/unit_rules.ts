/**
 * Unit bans, per seat, and Lab units, for the whole match.
 *
 * A seat never builds a kind banned for All or for itself. A Lab unit is built
 * only by a player who owns a Lab of their own. A ban beats the Lab. The
 * engine rules on both (`spec/semantics/production.md`); this module only says
 * what the lists are.
 */

import type { UnitKind } from "#/wasm/awbrn_wasm.js";
import {
  canonicalDraft,
  draftOf,
  ownLines,
  ownList,
  setDraftBans,
  storedSeats,
  type BanCatalog,
  type BanDraft,
} from "./ban_lists.ts";
import { slotsOn } from "./teams.ts";

export type UnitGroup = "ground" | "air" | "sea";

export interface UnitEntry {
  kind: UnitKind;
  name: string;
  cost: number;
  group: UnitGroup;
}

/** Every kind, grouped as the facilities build them and in cost order: the build list's order. */
export const unitCatalog: readonly UnitEntry[] = [
  { kind: "infantry", name: "Infantry", cost: 1000, group: "ground" },
  { kind: "mech", name: "Mech", cost: 3000, group: "ground" },
  { kind: "recon", name: "Recon", cost: 4000, group: "ground" },
  { kind: "apc", name: "APC", cost: 5000, group: "ground" },
  { kind: "artillery", name: "Artillery", cost: 6000, group: "ground" },
  { kind: "tank", name: "Tank", cost: 7000, group: "ground" },
  { kind: "anti-air", name: "Anti-Air", cost: 8000, group: "ground" },
  { kind: "missile", name: "Missile", cost: 12000, group: "ground" },
  { kind: "rocket", name: "Rocket", cost: 15000, group: "ground" },
  { kind: "md-tank", name: "MD Tank", cost: 16000, group: "ground" },
  { kind: "piperunner", name: "Piperunner", cost: 20000, group: "ground" },
  { kind: "neo-tank", name: "Neo Tank", cost: 22000, group: "ground" },
  { kind: "mega-tank", name: "Mega Tank", cost: 28000, group: "ground" },
  { kind: "t-copter", name: "T-Copter", cost: 5000, group: "air" },
  { kind: "b-copter", name: "B-Copter", cost: 9000, group: "air" },
  { kind: "fighter", name: "Fighter", cost: 20000, group: "air" },
  { kind: "bomber", name: "Bomber", cost: 22000, group: "air" },
  { kind: "stealth", name: "Stealth", cost: 24000, group: "air" },
  { kind: "black-bomb", name: "Black Bomb", cost: 25000, group: "air" },
  { kind: "black-boat", name: "Black Boat", cost: 7500, group: "sea" },
  { kind: "lander", name: "Lander", cost: 12000, group: "sea" },
  { kind: "cruiser", name: "Cruiser", cost: 18000, group: "sea" },
  { kind: "sub", name: "Submarine", cost: 20000, group: "sea" },
  { kind: "battleship", name: "Battleship", cost: 28000, group: "sea" },
  { kind: "carrier", name: "Carrier", cost: 30000, group: "sea" },
];

export const unitGroups: readonly { group: UnitGroup; name: string }[] = [
  { group: "ground", name: "Ground" },
  { group: "air", name: "Air" },
  { group: "sea", name: "Sea" },
];

const catalogOrder = new Map(unitCatalog.map((entry, index) => [entry.kind, index]));

export function isUnitKind(value: unknown): value is UnitKind {
  return catalogOrder.has(value as UnitKind);
}

export function unitName(kind: UnitKind): string {
  return unitCatalog[catalogOrder.get(kind)!]!.name;
}

/** A list as a match stores it: known kinds, once each, in catalog order. */
export function unitList(kinds: Iterable<string>): UnitKind[] {
  return [...new Set(kinds)]
    .filter(isUnitKind)
    .sort((left, right) => catalogOrder.get(left)! - catalogOrder.get(right)!);
}

/** What the match stores. */
export interface UnitSettings {
  unitBans?: readonly UnitKind[];
  seatUnitBans?: readonly (readonly UnitKind[])[];
  labUnits?: readonly UnitKind[];
}

/** What the editors hold. A Lab unit may be banned for a seat, but never for All. */
export interface UnitRules {
  bans: BanDraft<UnitKind>;
  labUnits: readonly UnitKind[];
}

export const NO_UNIT_RULES: UnitRules = { bans: { all: [], seats: [] }, labUnits: [] };

/** A seat may lose every kind: its army is then the one the map deploys. */
const unitBanCatalog: BanCatalog<UnitKind> = { list: unitList, leavesEnough: () => true };

/** The rules with a list for each of `seatCount` seats. */
export function unitRules(settings: UnitSettings, seatCount: number): UnitRules {
  return {
    bans: draftOf(settings.unitBans ?? [], settings.seatUnitBans, seatCount),
    labUnits: settings.labUnits ?? [],
  };
}

/** The rules as a new match stores them. A kind every seat bans is no Lab unit. */
export function canonicalUnits(settings: UnitSettings, seatCount: number) {
  const rules = unitRules(settings, seatCount);
  const { all, seats } = canonicalDraft(unitBanCatalog, rules.bans);
  return {
    unitBans: all,
    seatUnitBans: storedSeats(seats),
    labUnits: unitList(rules.labUnits).filter((kind) => !all.includes(kind)),
  };
}

/** One seat's own list as it is stored. */
export function ownUnitBans(kinds: Iterable<UnitKind>, all: Iterable<UnitKind>): UnitKind[] {
  return ownList(unitBanCatalog, kinds, all);
}

/** Whether no seat may build a kind: banned for All, or by every seat's own list. */
export function isBannedForEverySeat(bans: BanDraft<UnitKind>, kind: UnitKind): boolean {
  return (
    bans.all.includes(kind) ||
    (bans.seats.length > 0 && bans.seats.every((own) => own.includes(kind)))
  );
}

/** Ban or lift kinds. A ban every seat holds takes the kind off the Lab list. */
export function setUnitBans(
  rules: UnitRules,
  target: "all" | readonly number[],
  kinds: readonly UnitKind[],
  isBanned: boolean,
): UnitRules {
  const bans = setDraftBans(unitBanCatalog, rules.bans, target, kinds, isBanned);
  return { bans, labUnits: rules.labUnits.filter((kind) => !isBannedForEverySeat(bans, kind)) };
}

/** Put a kind on the Lab list, which lifts a ban every seat holds, or take it off. */
export function setLabUnit(rules: UnitRules, kind: UnitKind, isLab: boolean): UnitRules {
  const { all, seats } = rules.bans;
  const without = (kinds: UnitKind[]) => kinds.filter((entry) => entry !== kind);
  return {
    bans:
      isLab && isBannedForEverySeat(rules.bans, kind)
        ? { all: without(all), seats: seats.map(without) }
        : rules.bans,
    labUnits: isLab
      ? unitList([...rules.labUnits, kind])
      : rules.labUnits.filter((entry) => entry !== kind),
  };
}

/**
 * The read-back past All: what a whole side bans, once, then what sets seats
 * apart, one line per distinct list.
 */
export function unitLines(
  { seats }: BanDraft<UnitKind>,
  teams: readonly number[],
): { team: number | null; slots: number[]; kinds: UnitKind[] }[] {
  const lines = ownLines(seats, teams, unitList);
  return lines
    .flatMap(({ apart, shared, slots, team }, index) => {
      const isSidesFirst = lines.findIndex((line) => line.team === team) === index;
      return [
        ...(team !== null && isSidesFirst
          ? [{ team, slots: slotsOn(teams, team), kinds: shared }]
          : []),
        { team, slots, kinds: apart },
      ];
    })
    .filter((line) => line.kinds.length > 0);
}

/**
 * The rules on a map with or without a Lab. Where no Lab stands, a Lab unit
 * can never be built, so it is banned, which says the same thing where the
 * host can see it.
 */
export function unitRulesForMap(rules: UnitRules, hasLab: boolean): UnitRules {
  return hasLab || rules.labUnits.length === 0
    ? rules
    : setUnitBans(rules, "all", rules.labUnits, true);
}

/** The AWBW terrain ids of a Lab, neutral or held by any army. */
const LAB_TERRAIN_IDS: ReadonlySet<number> = new Set([
  138, 139, 140, 141, 142, 143, 144, 145, 146, 147, 148, 154, 161, 168, 175, 186, 193, 201, 208,
  215, 222,
]);

/** Where the map's Labs stand, as tile indexes into its terrain. */
export function labTiles(terrain: readonly number[]): number[] {
  return terrain.flatMap((id, index) => (LAB_TERRAIN_IDS.has(id) ? [index] : []));
}

/** A neutral Lab's cell in the terrain atlas. A test holds it to the map editor's palette. */
export const LAB_SPRITE_INDEX = 286;
