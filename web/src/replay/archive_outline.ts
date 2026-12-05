import { getCoAbilities } from "#/co_abilities.ts";
import { getCoPortraitByAwbwId } from "#/components/co_portraits.ts";
import type { ActionSummary, LogBoundary } from "#/matches/components/turn_log.ts";
import { isUnitKind, unitName } from "#/matches/unit_rules.ts";
import type { UnitKind } from "#/wasm/awbrn_wasm.js";

/**
 * An archive's outline, read in the page while the engine loads the same file:
 * one boundary per moment, the opening included, with the day, the seat that
 * acted and what it did.
 *
 * The engine replays the archive to find its turns but does not report them,
 * so this reads the archive's own record of them. The screen checks the count
 * against the engine's and drops an outline that disagrees.
 *
 * Null when the archive cannot be read this way (an unknown shape, or a browser
 * without `DecompressionStream`).
 */
export async function readArchiveOutline(bytes: Uint8Array): Promise<LogBoundary[] | null> {
  try {
    const first = bytes.find((byte) => !isWhitespace(byte));
    if (first === OPEN_BRACE) {
      return awbrnOutline(JSON.parse(new TextDecoder().decode(bytes)) as unknown);
    }
    const log = await readAwbwActionLog(bytes);
    return log === null ? null : awbwOutline(log);
  } catch (error) {
    console.warn("The replay's outline could not be read:", error);
    return null;
  }
}

/* ---------------------------------------------------------------- AWBRN */

interface AwbrnAction {
  player: number;
  command: { type: string; [field: string]: unknown };
}

/**
 * An AWBRN archive: the setup (its seats, in turn order) and every action with
 * the seat that took it. The turn passes when the seat holding it ends it or
 * resigns, and the day turns over when it passes back to an earlier seat.
 */
export function awbrnOutline(archive: unknown): LogBoundary[] | null {
  if (!isRecord(archive) || !isRecord(archive.setup) || !Array.isArray(archive.actions)) {
    return null;
  }
  const players: unknown[] = Array.isArray(archive.setup.players) ? archive.setup.players : [];
  const seats = players.length;
  const actions = archive.actions.filter(isAwbrnAction);
  if (seats === 0 || actions.length !== archive.actions.length) return null;

  const out = new Set<number>();
  // The seat holding the turn: whoever takes the next action that is not a
  // resignation, since any seat may resign while another is moving.
  const holderAfter = (index: number) =>
    actions.slice(index).find((action) => action.command.type !== "resign")?.player;
  const nextSeat = (seat: number) => {
    for (let step = 1; step <= seats; step += 1) {
      const candidate = (seat + step) % seats;
      if (!out.has(candidate)) return candidate;
    }
    return seat;
  };

  let day = 1;
  let holder = holderAfter(0) ?? 0;
  const boundaries: LogBoundary[] = [{ day, actingSlot: null }];
  const board = new AwbrnBoard();
  actions.forEach((action, index) => {
    const type = action.command.type;
    if (type === "resign") out.add(action.player);
    const passes =
      action.player === holder && (type === "endTurn" || type === "resign" || type === "timeout");
    if (passes) {
      const next = holderAfter(index + 1) ?? nextSeat(holder);
      if (next <= holder) day += 1;
      holder = next;
    }
    const seat = players[action.player];
    const coId = isRecord(seat) && typeof seat.coId === "number" ? seat.coId : null;
    boundaries.push({
      day,
      actingSlot: action.player,
      summary: awbrnSummary(action, coId, board),
    });
  });
  return boundaries;
}

function isAwbrnAction(value: unknown): value is AwbrnAction {
  return (
    isRecord(value) &&
    typeof value.player === "number" &&
    isRecord(value.command) &&
    typeof value.command.type === "string"
  );
}

/** What a move's order says the unit did, by the order. */
const AWBRN_MOVE_VERBS: Record<string, { verb: string; object?: string }> = {
  attack: { verb: "Attacked" },
  explode: { verb: "Exploded" },
  hide: { verb: "Hid" },
  join: { verb: "Joined" },
  launch: { verb: "Launched", object: "a missile" },
  load: { verb: "Loaded" },
  repair: { verb: "Repaired" },
  supply: { verb: "Resupplied units" },
  unhide: { verb: "Came out of hiding" },
  unload: { verb: "Unloaded" },
};

/** The full capture count, and the most one unit's step takes off it. */
const CAPTURE_POINTS = 20;
const FULL_HEALTH = 10;

/**
 * What an AWBRN archive's commands say of the board, which the commands do
 * not: which army's unit stands where, of what kind, and whether it is
 * certainly whole, and how far each capture has got. A unit is known by the
 * tile it stands on, since a move's path starts there. Anything a command
 * leaves unsure (a fight, a power, a strike, cargo put down) is forgotten
 * rather than guessed, so a capture is called finished only where it must be.
 */
class AwbrnBoard {
  private readonly units = new Map<string, { kind: UnitKind | null; health: number | null }>();
  private readonly captures = new Map<
    string,
    { player: number; unit: unknown; points: number | null }
  >();

  build(tile: { x: number; y: number } | null, kind: UnitKind | null): void {
    if (tile) this.units.set(tileKey(tile), { kind, health: FULL_HEALTH });
  }

  kindAt(tile: { x: number; y: number } | null): UnitKind | null {
    return tile ? (this.units.get(tileKey(tile))?.kind ?? null) : null;
  }

  /**
   * A unit leaves its tile for the path's last one, which ends any capture it
   * left. One that boards a transport or joins a unit is not set down there.
   * One set down there takes the place of whatever was known there before,
   * even when nothing is known of it.
   */
  move(
    from: { x: number; y: number } | null,
    to: { x: number; y: number } | null,
    isSetDown: boolean,
  ): { kind: UnitKind | null; health: number | null } | undefined {
    if (from === null) return undefined;
    const key = tileKey(from);
    const unit = this.units.get(key);
    if (to !== null && tileKey(to) === key) return unit;
    this.units.delete(key);
    this.captures.delete(key);
    if (to !== null && isSetDown) {
      if (unit) this.units.set(tileKey(to), unit);
      else this.units.delete(tileKey(to));
    }
    return unit;
  }

  /** A unit whose health is no longer certain. */
  doubt(tile: { x: number; y: number } | null, kind: UnitKind | null = null): void {
    if (tile === null) return;
    const key = tileKey(tile);
    this.units.set(key, { kind: this.units.get(key)?.kind ?? kind, health: null });
  }

  doubtAll(): void {
    for (const unit of this.units.values()) unit.health = null;
  }

  /**
   * One step of a capture by `unit`: whether it was the first, and whether it
   * finished. A count goes on only under the unit that began it, so one that
   * takes over a property another unit left half taken starts again.
   */
  capture(
    player: number,
    unit: unknown,
    tile: { x: number; y: number },
  ): { isFirst: boolean; isDone: boolean } {
    const key = tileKey(tile);
    const health = this.units.get(key)?.health ?? null;
    const before = this.captures.get(key);
    const isFirst = before?.player !== player || before.unit !== unit;
    const taken = isFirst ? 0 : before.points;
    const points = taken === null || health === null ? null : taken + health;
    if (points !== null && points >= CAPTURE_POINTS) {
      this.captures.delete(key);
      return { isFirst, isDone: true };
    }
    this.captures.set(key, { player, unit, points });
    return { isFirst, isDone: false };
  }
}

function tileKey(tile: { x: number; y: number }): string {
  return `${tile.x},${tile.y}`;
}

function awbrnSummary(
  action: AwbrnAction,
  coId: number | null,
  board: AwbrnBoard,
): ActionSummary | null {
  const command = action.command;
  switch (command.type) {
    case "build": {
      const kind = isUnitKind(command.unit_type) ? command.unit_type : null;
      const tile = readTile(command.position);
      board.build(tile, kind);
      return { unit: kind, verb: "Built", tile };
    }
    case "moveUnit": {
      const path = Array.isArray(command.path) ? command.path : [];
      const order = isRecord(command.action) ? command.action : { type: "wait" };
      const end = readTile(path[path.length - 1]);
      const there = board.kindAt(end);
      const isBoarding = order.type === "load" || order.type === "join";
      const kind = board.move(readTile(path[0]), end, !isBoarding)?.kind ?? null;
      // An attack or a missile is placed where it lands; cargo, where it is put down.
      const aimed = readTile(order.target) ?? readTile(order.position);
      switch (order.type) {
        case "capture": {
          if (end === null) return { unit: kind, verb: "Began capturing", tile: null };
          const step = board.capture(action.player, command.unit_id, end);
          const verb = step.isDone
            ? "Captured"
            : step.isFirst
              ? "Began capturing"
              : "Kept capturing";
          return { unit: kind, verb, tile: end };
        }
        case "attack": {
          const target = board.kindAt(aimed);
          board.doubt(aimed);
          board.doubt(end);
          return {
            unit: kind,
            verb: "Attacked",
            ...(target ? { object: unitName(target) } : {}),
            tile: aimed ?? end,
          };
        }
        case "load":
          return {
            unit: kind,
            verb: "Loaded into",
            object: there ? unitName(there) : "a transport",
            tile: end,
          };
        case "join":
          board.doubt(end, kind);
          return {
            unit: kind,
            verb: "Joined",
            ...(there ? { object: unitName(there) } : {}),
            tile: end,
          };
        case "unload":
          board.doubt(aimed);
          return { unit: kind, verb: "Unloaded", tile: aimed ?? end };
        case "explode":
        case "launch":
          board.doubtAll();
          break;
      }
      const named = AWBRN_MOVE_VERBS[String(order.type)];
      if (named === undefined) {
        return { unit: kind, verb: path.length <= 1 ? "Waited" : "Moved", tile: end };
      }
      return { unit: kind, ...named, tile: aimed ?? end };
    }
    case "unload": {
      const tile = readTile(command.position);
      board.doubt(tile);
      return { unit: null, verb: "Unloaded", tile };
    }
    case "deleteUnit":
      return { unit: null, verb: "Deleted", object: "a unit", tile: null };
    case "activatePower": {
      board.doubtAll();
      const coKey = coId === null ? undefined : getCoPortraitByAwbwId(coId)?.key;
      const abilities = coKey ? getCoAbilities(coKey) : null;
      const isSuper = command.level === "scop";
      const power = isSuper ? abilities?.superPower : abilities?.power;
      return {
        unit: null,
        verb: "Used",
        object: power?.name ?? (isSuper ? "a super power" : "a CO power"),
        tile: null,
      };
    }
    case "endTurn":
      return { unit: null, verb: "Ended turn", tile: null };
    case "resign":
      return { unit: null, verb: "Resigned", tile: null };
    case "timeout":
      return { unit: null, verb: "Ran out of time", tile: null };
    default:
      return null;
  }
}

/* ---------------------------------------------------------------- AWBW */

/**
 * An AWBW archive's action log: one line per turn,
 * `p:<player>;d:<day>;a:<PHP array of JSON actions>`. Every action in a line
 * was taken in that turn; the boundary after a turn's last action is already
 * the next turn's.
 */
function awbwOutline(log: Uint8Array): LogBoundary[] | null {
  const turns = readAwbwTurns(log);
  if (turns.length === 0) return null;

  const boundaries: LogBoundary[] = [{ day: turns[0]!.day, actingSlot: null }];
  const known = new KnownUnits();
  turns.forEach((turn, turnIndex) => {
    const nextDay = turns[turnIndex + 1]?.day ?? turn.day;
    turn.actions.forEach((action, actionIndex) => {
      const isLast = actionIndex === turn.actions.length - 1;
      boundaries.push({
        day: isLast ? nextDay : turn.day,
        actingSlot: turn.player,
        summary: awbwSummary(action, turn.player, known),
      });
    });
  });
  return boundaries;
}

interface AwbwTurn {
  player: number;
  day: number;
  actions: unknown[];
}

const TURN_HEAD = /^p:(\d+);d:(\d+);/;

function readAwbwTurns(log: Uint8Array): AwbwTurn[] {
  const turns: AwbwTurn[] = [];
  const decoder = new TextDecoder();
  let start = 0;
  while (start < log.length) {
    let end = log.indexOf(NEWLINE, start);
    if (end === -1) end = log.length;
    const line = log.subarray(start, end);
    start = end + 1;
    const head = TURN_HEAD.exec(decoder.decode(line.subarray(0, 48)));
    if (!head) continue;
    turns.push({
      player: Number(head[1]),
      day: Number(head[2]),
      actions: readSerializedStrings(line, head[0].length).map((json) => {
        try {
          return JSON.parse(decoder.decode(json)) as unknown;
        } catch {
          return null;
        }
      }),
    });
  }
  return turns;
}

/**
 * Every PHP string (`s:<bytes>:"…";`) in a serialized value, in order. The
 * array that holds a turn's actions has no other strings in it, and each
 * string is skipped whole, so nothing inside an action's JSON is mistaken for
 * the next one.
 */
function readSerializedStrings(line: Uint8Array, from: number): Uint8Array[] {
  const strings: Uint8Array[] = [];
  let at = from;
  while (at < line.length) {
    const marker = findStringMarker(line, at);
    if (marker === -1) break;
    let cursor = marker + 2;
    let length = 0;
    while (cursor < line.length && isDigit(line[cursor]!)) {
      length = length * 10 + (line[cursor]! - DIGIT_ZERO);
      cursor += 1;
    }
    if (line[cursor] !== COLON || line[cursor + 1] !== QUOTE) {
      at = marker + 2;
      continue;
    }
    const begin = cursor + 2;
    strings.push(line.subarray(begin, begin + length));
    at = begin + length;
  }
  return strings;
}

function findStringMarker(line: Uint8Array, from: number): number {
  for (let index = from; index < line.length - 2; index += 1) {
    if (line[index] === LETTER_S && line[index + 1] === COLON && isDigit(line[index + 2]!)) {
      return index;
    }
  }
  return -1;
}

/** What an AWBW action says the army or the unit did, where the action alone says it. */
const AWBW_VERBS: Record<string, string> = {
  Build: "Built",
  End: "Ended turn",
  Explode: "Exploded",
  Resign: "Resigned",
  Tag: "Tagged",
};

/**
 * The units an AWBW log has named so far, by id, and where each was last
 * seen: a target is named only by its id, and a unit acting where it stands
 * not at all. Kept in the order they were last seen.
 */
class KnownUnits {
  private readonly units = new Map<number, { kind: UnitKind; tile: string | null }>();

  see(id: number, kind: UnitKind, tile: { x: number; y: number } | null): void {
    this.units.delete(id);
    this.units.set(id, { kind, tile: tile && `${tile.x},${tile.y}` });
  }

  get(id: unknown): UnitKind | undefined {
    return this.units.get(Number(id))?.kind;
  }

  private readonly captures = new Map<string, { player: number; left: number }>();

  /**
   * Whether a capture that leaves `left` points to take continues one the
   * army had under way there: the count went down, by no more than a step.
   */
  continuesCapture(player: number, tile: { x: number; y: number } | null, left: number): boolean {
    if (tile === null) return false;
    const key = `${tile.x},${tile.y}`;
    const before = this.captures.get(key);
    if (left === 0 || left >= CAPTURE_POINTS) this.captures.delete(key);
    else this.captures.set(key, { player, left });
    return (
      before !== undefined &&
      before.player === player &&
      left < before.left &&
      before.left - left <= FULL_HEALTH
    );
  }

  /** The unit last seen arriving on a tile. */
  at(tile: { x: number; y: number } | null): UnitKind | null {
    if (tile === null) return null;
    const key = `${tile.x},${tile.y}`;
    let found: UnitKind | null = null;
    for (const unit of this.units.values()) if (unit.tile === key) found = unit.kind;
    return found;
  }
}

/**
 * What one AWBW action did, said as the log says it: the unit that acted, by
 * its kind where the log or an earlier action named it, what it did and to
 * what, and the tile it happened on. The log keeps each unit as every viewer
 * saw it; the first viewer shown it is read. Null for what is not an action.
 */
function awbwSummary(action: unknown, player: number, known: KnownUnits): ActionSummary | null {
  if (!isRecord(action) || typeof action.action !== "string") return null;
  const kind = action.action;
  if (kind === "Power") {
    const name = typeof action.powerName === "string" ? action.powerName : "a CO power";
    return { unit: null, verb: "Used", object: name, tile: null };
  }
  const move = isRecord(action.Move) ? action.Move : null;
  const detail = isRecord(action[kind]) ? (action[kind] as Record<string, unknown>) : null;
  // The unit that acted: a new unit, the unit an action moved first, or the
  // unit a plain move or an unload names.
  const unit =
    seenUnit(isRecord(action.newUnit) ? action.newUnit : null, known) ??
    seenUnit(move && isRecord(move.unit) ? move.unit : null, known) ??
    seenUnit(isRecord(action.unit) ? action.unit : null, known);
  const at = (
    verb: string,
    tile: { x: number; y: number } | null,
    object?: string,
    actor: UnitKind | null = unit?.kind ?? null,
  ): ActionSummary => ({ unit: actor, verb, ...(object ? { object } : {}), tile });

  switch (kind) {
    case "Move":
      return at(hasMoved(action.paths) ? "Moved" : "Waited", unit?.tile ?? null);
    case "Fire": {
      const combat = fireInfo(detail);
      const attacker = combat ? readCombatant(combat.attacker) : null;
      const defender = combat ? readCombatant(combat.defender) : null;
      const target = defender ? known.get(defender.id) : undefined;
      const verb = defender?.hp === 0 ? "Destroyed" : attacker?.hp === 0 ? "Lost to" : "Attacked";
      return at(
        verb,
        defender?.tile ?? attacker?.tile ?? unit?.tile ?? null,
        target ? unitName(target) : "a unit",
        unit?.kind ?? (attacker ? (known.get(attacker.id) ?? null) : null),
      );
    }
    case "AttackSeam": {
      const tile = detail ? readTile({ x: detail.seamX, y: detail.seamY }) : null;
      const isBroken = detail !== null && Number(detail.buildings_hit_points) <= 0;
      const shooter = readCombatant(seamShooter(detail));
      return at(
        isBroken ? "Destroyed" : "Attacked",
        tile ?? unit?.tile ?? null,
        "Pipe Seam",
        unit?.kind ?? (shooter ? (known.get(shooter.id) ?? null) : null),
      );
    }
    case "Capt": {
      const building = detail && isRecord(detail.buildingInfo) ? detail.buildingInfo : null;
      const tile = building
        ? readTile({ x: building.buildings_x, y: building.buildings_y })
        : (unit?.tile ?? null);
      // A capture that is done leaves the count back at full, or at zero
      // where it ends the match.
      const left = building ? Number(building.buildings_capture) : Number.NaN;
      const isDone = left === 0 || left >= CAPTURE_POINTS;
      const name = building ? awbwPropertyName(building.terrain_name) : undefined;
      const isKept = Number.isFinite(left) && known.continuesCapture(player, tile, left);
      return at(
        isDone ? "Captured" : isKept ? "Kept capturing" : "Began capturing",
        tile ?? unit?.tile ?? null,
        name,
        unit?.kind ?? known.at(tile),
      );
    }
    case "Load": {
      const transport = detail ? known.get(seenValue(detail.transport)) : undefined;
      return at("Loaded into", unit?.tile ?? null, transport ? unitName(transport) : "a transport");
    }
    case "Unload": {
      const transport = known.get(action.transportID);
      return at(
        "Unloaded",
        unit?.tile ?? null,
        unit?.kind ? unitName(unit.kind) : undefined,
        transport ?? null,
      );
    }
    case "Join": {
      const joined = seenUnit(detail && isRecord(detail.unit) ? detail.unit : null, known);
      return at("Joined", unit?.tile ?? null, joined?.kind ? unitName(joined.kind) : undefined);
    }
    case "Repair": {
      const repaired = detail && isRecord(detail.repaired) ? seenValue(detail.repaired) : null;
      const target = isRecord(repaired) ? known.get(repaired.units_id) : undefined;
      return at(
        "Repaired",
        unit?.tile ?? null,
        target ? unitName(target) : undefined,
        unit?.kind ?? known.get(seenValue(detail?.unit)) ?? null,
      );
    }
    case "Supply":
      return at(
        "Resupplied units",
        unit?.tile ?? null,
        undefined,
        unit?.kind ?? known.get(seenValue(detail?.unit)) ?? null,
      );
    case "Hide":
    case "Unhide": {
      const isSub = unit?.kind === "sub";
      const verb =
        kind === "Hide" ? (isSub ? "Dived" : "Hid") : isSub ? "Surfaced" : "Came out of hiding";
      return at(verb, unit?.tile ?? null);
    }
    case "Launch": {
      // Placed where the missile lands, as a match places it.
      const target = detail ? readTile({ x: detail.targetX, y: detail.targetY }) : null;
      return at("Launched", target ?? unit?.tile ?? null, "a missile");
    }
    case "Delete": {
      const gone = detail ? known.get(seenValue(detail.unitId)) : undefined;
      return at("Deleted", null, gone ? unitName(gone) : "a unit", null);
    }
    default:
      return at(AWBW_VERBS[kind] ?? kind, unit?.tile ?? null);
  }
}

/** The first of an AWBW value kept per viewer that some viewer was shown. */
function seenValue(byViewer: unknown): unknown {
  if (!isRecord(byViewer)) return byViewer;
  return [byViewer.global, ...Object.values(byViewer)].find(
    (value) => value !== undefined && value !== null && value !== "" && value !== "?",
  );
}

/** Whether an AWBW move's path, as some viewer saw it, went anywhere. */
function hasMoved(paths: unknown): boolean {
  const path = seenValue(paths);
  return !Array.isArray(path) || path.length > 1;
}

/** A unit as an AWBW action reports it, keyed by who can see it; remembered by its id. */
function seenUnit(
  byViewer: Record<string, unknown> | null,
  known: KnownUnits,
): { kind: UnitKind | null; tile: { x: number; y: number } | null } | null {
  if (byViewer === null) return null;
  const unit = [byViewer.global, ...Object.values(byViewer)].find(isRecord);
  if (!unit || typeof unit.units_name !== "string") return null;
  const kind = awbwUnitKind(unit.units_name);
  const tile = readTile({ x: unit.units_x, y: unit.units_y });
  if (kind !== null && typeof unit.units_id === "number") known.see(unit.units_id, kind, tile);
  return { kind, tile };
}

/**
 * The exchange of fire the first viewer shown both sides of it saw. A viewer
 * who saw only one side (`global` sees neither) has a "?" for the other.
 */
function fireInfo(detail: Record<string, unknown> | null): Record<string, unknown> | null {
  return seenCombatInfo(
    detail,
    "combatInfoVision",
    (info) => isRecord(info.attacker) && isRecord(info.defender),
  );
}

/** The unit that fired on a pipe seam, as the first viewer shown it saw it. */
function seamShooter(detail: Record<string, unknown> | null): Record<string, unknown> | null {
  // A seam attack's combat info is the shooter itself.
  return seenCombatInfo(detail, "unit", (info) => info.units_id !== undefined);
}

function seenCombatInfo(
  detail: Record<string, unknown> | null,
  key: string,
  isWhole: (info: Record<string, unknown>) => boolean,
): Record<string, unknown> | null {
  const vision = detail && isRecord(detail[key]) ? detail[key] : null;
  if (vision === null) return null;
  for (const each of [vision.global, ...Object.values(vision)]) {
    if (isRecord(each) && isRecord(each.combatInfo) && isWhole(each.combatInfo)) {
      return each.combatInfo;
    }
  }
  return null;
}

/** One side of an AWBW exchange: its id, where it stood, and its health after. */
function readCombatant(
  side: unknown,
): { id: number; hp: number | null; tile: { x: number; y: number } | null } | null {
  if (!isRecord(side)) return null;
  return {
    id: Number(side.units_id),
    hp: typeof side.units_hit_points === "number" ? side.units_hit_points : null,
    tile: readTile({ x: side.units_x, y: side.units_y }),
  };
}

/** `Neutral City` → `City`, `Green Earth Com Tower` → `Com Tower`. */
function awbwPropertyName(name: unknown): string | undefined {
  if (typeof name !== "string") return undefined;
  const match = /(City|Base|Airport|Port|HQ|Com+ Tower|Lab)$/.exec(name);
  if (!match) return undefined;
  return match[1]!.startsWith("Com") ? "Com Tower" : match[1]!;
}

/** `Md.Tank` → `md-tank`, `Neotank` → `neo-tank`, `Black Boat` → `black-boat`. */
function awbwUnitKind(name: string): UnitKind | null {
  const slug = name
    .toLowerCase()
    .replace(/[.\s]+/g, "-")
    .replace(/^neotank$/, "neo-tank");
  return isUnitKind(slug) ? slug : null;
}

/**
 * The action log inside an AWBW .zip: the entry named `a<game id>`, itself
 * gzipped. Read with the browser's own `DecompressionStream`.
 */
async function readAwbwActionLog(zip: Uint8Array): Promise<Uint8Array | null> {
  if (typeof DecompressionStream === "undefined") return null;
  const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
  const directoryEnd = findDirectoryEnd(view);
  if (directoryEnd === -1) return null;
  const entries = view.getUint16(directoryEnd + 10, true);
  let at = view.getUint32(directoryEnd + 16, true);
  const decoder = new TextDecoder();
  for (let entry = 0; entry < entries; entry += 1) {
    if (at + 46 > zip.length || view.getUint32(at, true) !== CENTRAL_ENTRY) return null;
    const method = view.getUint16(at + 10, true);
    const size = view.getUint32(at + 20, true);
    const nameLength = view.getUint16(at + 28, true);
    const extraLength = view.getUint16(at + 30, true);
    const commentLength = view.getUint16(at + 32, true);
    const localAt = view.getUint32(at + 42, true);
    const name = decoder.decode(zip.subarray(at + 46, at + 46 + nameLength));
    at += 46 + nameLength + extraLength + commentLength;
    if (!/(^|\/)a\d+$/.test(name)) continue;
    if (view.getUint32(localAt, true) !== LOCAL_ENTRY) return null;
    const dataAt =
      localAt + 30 + view.getUint16(localAt + 26, true) + view.getUint16(localAt + 28, true);
    const stored = zip.subarray(dataAt, dataAt + size);
    const content =
      method === 0 ? stored : method === 8 ? await decompress(stored, "deflate-raw") : null;
    if (content === null) return null;
    return content[0] === 0x1f && content[1] === 0x8b ? gunzipMembers(content) : content;
  }
  return null;
}

/**
 * Gunzip a file of several gzip members, one after another (AWBW writes one
 * per turn). A browser's gzip stream stops at the end of the first member and
 * refuses what follows it, so each member is cut out and read on its own. The
 * members share their 10-byte header, which is what they are cut at.
 */
async function gunzipMembers(gzipped: Uint8Array): Promise<Uint8Array> {
  const header = gzipped.subarray(0, 10);
  const starts = [0];
  for (let at = 10; at <= gzipped.length - header.length; at += 1) {
    if (header.every((byte, index) => gzipped[at + index] === byte)) starts.push(at);
  }
  const members = await Promise.all(
    starts.map((start, index) =>
      decompress(gzipped.subarray(start, starts[index + 1] ?? gzipped.length), "gzip"),
    ),
  );
  const joined = new Uint8Array(members.reduce((total, member) => total + member.length, 0));
  let offset = 0;
  for (const member of members) {
    joined.set(member, offset);
    offset += member.length;
  }
  return joined;
}

function findDirectoryEnd(view: DataView): number {
  const lowest = Math.max(0, view.byteLength - 22 - 0xffff);
  for (let at = view.byteLength - 22; at >= lowest; at -= 1) {
    if (view.getUint32(at, true) === DIRECTORY_END) return at;
  }
  return -1;
}

async function decompress(bytes: Uint8Array, format: CompressionFormat): Promise<Uint8Array> {
  const stream = new Blob([bytes as BlobPart])
    .stream()
    .pipeThrough(new DecompressionStream(format));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

/* ---------------------------------------------------------------- shared */

function readTile(value: unknown): { x: number; y: number } | null {
  if (!isRecord(value)) return null;
  const x = Number(value.x);
  const y = Number(value.y);
  return Number.isFinite(x) && Number.isFinite(y) ? { x, y } : null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isWhitespace(byte: number): boolean {
  return byte === 0x20 || byte === 0x09 || byte === 0x0a || byte === 0x0d;
}

function isDigit(byte: number): boolean {
  return byte >= DIGIT_ZERO && byte <= DIGIT_ZERO + 9;
}

const OPEN_BRACE = 0x7b;
const NEWLINE = 0x0a;
const LETTER_S = 0x73;
const COLON = 0x3a;
const QUOTE = 0x22;
const DIGIT_ZERO = 0x30;
const DIRECTORY_END = 0x06054b50;
const CENTRAL_ENTRY = 0x02014b50;
const LOCAL_ENTRY = 0x04034b50;
