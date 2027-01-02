import type { Lesson } from "#/engine/worker_module.ts";
import type { PlayerCommand } from "#/matches/match_protocol.ts";
import type {
  LessonReport,
  Observation,
  ObservedEvent,
  ObservedUnitRef,
  UnitKind,
} from "#/wasm/awbrn_wasm.js";

/*
 * What a lesson says and asks, read from the reports of its board. A lesson is a match: nothing here
 * touches the board, and the board knows nothing of this.
 */

/** Column and row, from the top left. */
export type At = readonly [x: number, y: number];
type Army = "red" | "blue";
type OneOrMore<T> = T | readonly T[];

/** True when all it names is true. */
export interface Condition {
  all?: readonly Condition[];
  any?: readonly Condition[];
  /** The lesson has opened. */
  start?: true;
  /** It is the player's turn, on this day or later. */
  day?: number;
  /** A goal has been met. */
  goal?: string;
  /** The player owns so many of these properties: all, unless `atLeast`. */
  own?: readonly At[];
  /** So many of these pipe seams are open ground. */
  broken?: readonly At[];
  atLeast?: number;
  /** Units the player sees now. `in` is a box, corners included; `hp` is the least, out of 100;
   * `aboard` is what carries them. */
  units?: {
    army: Army;
    kind?: OneOrMore<UnitKind>;
    in?: readonly [number, number, number, number];
    hp?: number;
    aboard?: UnitKind;
  };
  min?: number;
  max?: number;
  /** An event the player saw, `times` over; each of their own units counts once. */
  seen?: Seen;
  times?: number;
  /** The player has a power of this level in effect. */
  power?: "cop" | "scop";
  /** What the player is about to do, before any order. */
  doing?: {
    /** The kind of the unit in hand. */
    kind?: OneOrMore<UnitKind>;
    /** Its menu is open, with none of these orders. */
    lacks?: OneOrMore<string>;
    /** It would leave its tile, or would not. */
    moved?: boolean;
    /** An enemy stands at least and at most this far from where it stops. */
    foe?: readonly [number, number];
    /** It stops on a property the player does not own. */
    on?: "property";
    /** The player pressed a Black Boat that will not take it. */
    refused?: "boat";
  };
}

/** What an event must be, in all it names. */
interface Seen {
  type?: ObservedEvent["type"];
  reason?: OneOrMore<string>;
  /** Of a public event, what it tells; of any other, the kind of its unit. */
  kind?: OneOrMore<UnitKind> | "power-activated";
  /** Whose unit it is, and what it fought. */
  of?: Army;
  toKind?: OneOrMore<UnitKind>;
  /** Who fired in a fight, and with what. */
  by?: Army;
  byKind?: OneOrMore<UnitKind>;
  /** In whose turn. */
  turn?: Army;
  /** On this tile, as "3,4". */
  at?: string;
  /** What is left to capture of it, of 20. */
  left?: readonly number[];
}

export interface Line {
  who: string;
  text: string;
}

export interface Goal {
  id: string;
  text: string;
  /** Without it, only winning the match meets it. */
  when?: Condition;
  /** What to do for it, said again on a morning with no other word of it. */
  ask: Line;
  /** What it is about on the board, each marked until a unit of the player's stands there. */
  at?: readonly At[];
  /** The last day it is worth meeting on. The next goal then takes its place. */
  by?: number;
}

/**
 * What is said, and when. With `when`, once it is true; without, when its id is called for, as "win"
 * or "late-village". Each time it says the next of `say`: alone, once in the lesson.
 */
export interface Moment {
  id: string;
  when?: Condition;
  say: readonly (readonly Line[])[];
}

/** One lesson, as its file holds it. */
export interface LessonFile {
  id: string;
  region: string;
  title: string;
  speaker: string;
  /** What its commander says of it on the map. */
  brief: string;
  setup: Lesson;
  /** Blue's orders on the first day. From then on, and without them, the Easy CPU plays. */
  firstDay?: readonly PlayerCommand[];
  /** The orders the lesson opens with: the unit to pick up, then the tile to take it to. */
  marks: readonly { unit: number; tile: At }[];
  goals: readonly Goal[];
  /** The first that is true and has something left to say speaks. */
  moments: readonly Moment[];
}

/** An event, with whose units it touched, of what kind, in whose turn. */
type Happening = Readonly<Record<string, unknown>>;

/** How a lesson stands. Kept whole for each morning, so to start again from one is to unsay the rest. */
export interface Standing {
  board: Observation | null;
  /** How many goals are behind the player, met or too late, in order. */
  met: number;
  /** The day the open goal began. */
  began: number;
  happened: readonly Happening[];
  /** How often each moment spoke, and how much had happened by then. */
  said: Readonly<Record<string, { times: number; at: number }>>;
  /** What was said, oldest first. */
  log: readonly (readonly Line[])[];
  /** Where the player last lost a unit, until they next end their turn. */
  fell: At | null;
  end: "won" | "lost" | null;
}

export const OPENING: Standing = {
  board: null,
  met: 0,
  began: 1,
  happened: [],
  said: {},
  log: [],
  fell: null,
  end: null,
};

/** The one commander of the lessons who is not on the player's side. */
export const ENEMY = "olaf";
/** The player's seat in every lesson. */
export const PLAYER = 0;
export const isPlayers = (id: unknown) => id === String(PLAYER);

/** How the lesson stands after a report. */
export function hear(lesson: LessonFile, was: Standing, report: LessonReport): Standing {
  const board = report.observation;
  // A board gone back to has nothing new to say.
  if (was.board !== null && report.events.length === 0) return { ...was, board };
  const { events, fell } = describe(was.board ?? board, report.events);
  const isTurn = isPlayers(board.turn.active_player);
  let next: Standing = {
    ...was,
    board,
    happened: [...was.happened, ...events],
    fell: fell ?? (isTurn ? was.fell : null),
  };
  const isWon = report.outcome === "won";
  let late: string | null = null;
  while (next.met < lesson.goals.length) {
    const { by = Infinity, id, when } = lesson.goals[next.met]!;
    // To win the match is to win the lesson, whatever goal was open.
    const isMet = isWon || (when !== undefined && holds(when, next));
    if (!isMet && !(isTurn && report.outcome === undefined && board.turn.day > by)) break;
    next = passed(next, id, isMet ? "goal" : "goal-late");
    late = isMet ? null : id;
  }
  if (next.met === lesson.goals.length) {
    const isRout = isWon && events.some(isBlueLoss) && momentOf(lesson, "win-rout");
    return end(lesson, next, "won", isRout ? "win-rout" : "win", "exit");
  }
  if (report.outcome !== undefined) return end(lesson, next, "lost", "lost-match", "gloat");
  if (!isTurn) return next;
  // What was said yesterday has been read.
  if (was.board !== null && !isPlayers(was.board.turn.active_player)) {
    next = { ...next, log: [...next.log, []] };
  }
  const isMorning = next.log.length > was.log.length;
  next = late ? call(lesson, next, [`late-${late}`]) : speak(lesson, next);
  // A morning with nothing new from the player's side asks for the open goal again.
  const ask = lesson.goals[next.met]?.ask;
  return isMorning && ask && !next.log.at(-1)?.some(({ who }) => who !== ENEMY)
    ? say(next, [...(next.log.at(-1) ?? []), ask])
    : next;
}

const passed = (was: Standing, id: string, type: "goal" | "goal-late"): Standing => ({
  ...was,
  met: was.met + 1,
  began: was.board?.turn.day ?? was.began,
  happened: [...was.happened, { type, id }],
});

const isBlueLoss = ({ of, reason, type }: Happening) =>
  type === "unit-removed" && of === "blue" && /^(combat|fuel)/.test(String(reason));

function end(lesson: LessonFile, was: Standing, how: "won" | "lost", ...cues: string[]): Standing {
  return call(lesson, { ...was, end: how }, cues);
}

export const momentOf = (lesson: LessonFile, id: string) =>
  lesson.moments.find((moment) => moment.id === id);

/** Says these moments together, those there are. */
function call(lesson: LessonFile, was: Standing, ids: readonly string[]): Standing {
  const lines: Line[] = [];
  const said = { ...was.said };
  for (const id of ids) {
    const moment = momentOf(lesson, id);
    const times = said[id]?.times ?? 0;
    if (!moment || (moment.say.length === 1 && times > 0)) continue;
    lines.push(...moment.say[times % moment.say.length]!);
    said[id] = { times: times + 1, at: was.happened.length };
  }
  return say({ ...was, said }, lines);
}

/** Says the first moment that has come and has something left to say. */
function speak(lesson: LessonFile, was: Standing, doing?: Doing): Standing {
  const moment = lesson.moments.find(({ id, say: lines, when }) => {
    const said = was.said[id];
    if (when === undefined || (said && said.times >= lines.length)) return false;
    if (!!when.doing !== !!doing) return false;
    // To speak again, it must have come again.
    const happened = said ? was.happened.slice(said.at) : was.happened;
    return holds(when, { ...was, happened }, doing);
  });
  return moment ? call(lesson, was, [moment.id]) : was;
}

const say = (was: Standing, lines: readonly Line[]): Standing =>
  lines.length === 0 ? was : { ...was, log: [...was.log, lines] };

/** What the player is about to do, which no report tells. */
export interface Doing {
  unit: { unit: UnitKind; position: Tile } | null;
  menu: { orders: readonly string[]; stop: Tile } | null;
  refused: Tile | null;
}
interface Tile {
  x: number;
  y: number;
}

/** What the lesson says to an order in the making. */
export function watch(lesson: LessonFile, was: Standing, doing: Doing): Standing {
  const isTurn = isPlayers(was.board?.turn.active_player);
  return was.end === null && isTurn ? speak(lesson, was, doing) : was;
}

/** Back in `to`, after a loss. What was said by name stays said. */
export function startAgain(lesson: LessonFile, to: Standing, from: Standing): Standing {
  const byName = Object.entries(from.said).filter(([id]) => !momentOf(lesson, id)?.when);
  const said = { ...to.said, ...Object.fromEntries(byName) };
  return call(lesson, { ...to, said, fell: null }, ["again"]);
}

/** The tiles the lesson points at: the first order's next, where a unit was lost, or the goal's. */
export function marksOf(
  lesson: LessonFile,
  { board, fell, met }: Standing,
  { menu, unit: inHand }: Doing,
): readonly { tile: At; isLoss?: boolean }[] {
  for (const { unit, tile } of met === 0 && board ? lesson.marks : []) {
    const found = board!.units.find(({ ref }) => ref.type === "friendly" && ref.unit === unit);
    if (found?.action !== "ready" || found.location.type !== "board") continue;
    if (!inHand || !isAt(found.location, inHand.position))
      return [{ tile: found.location.position }];
    // From there on the board shows the way itself.
    return menu || same(found.location.position, tile) ? [] : [{ tile }];
  }
  const isHeld = (tile: At) =>
    board?.units.some(
      ({ location, owner }) =>
        isPlayers(owner) && location.type === "board" && same(location.position, tile),
    );
  const goal = lesson.goals[met]?.at ?? [];
  return [
    ...(fell ? [{ tile: fell, isLoss: true }] : []),
    ...goal.filter((tile) => !(fell && same(tile, fell))).map((tile) => ({ tile })),
  ].filter(({ tile }) => !isHeld(tile));
}

const same = (a: At, b: At) => a[0] === b[0] && a[1] === b[1];

/** The events, each told with the armies and kinds of its units, and the tile the player lost a unit on. */
function describe(before: Observation, events: readonly ObservedEvent[]) {
  const kinds = new Map<string, UnitKind>();
  const places = new Map<number, At>();
  const place = (unit: Observation["units"][number], at?: At) => {
    const on = at ?? (unit.location.type === "board" ? unit.location.position : null);
    if (unit.ref.type === "friendly") {
      kinds.set(`#${unit.ref.unit}`, unit.kind);
      if (on) places.set(unit.ref.unit, on);
    } else if (on) kinds.set(on.join(), unit.kind);
  };
  for (const unit of before.units) place(unit);
  // An enemy is known by where it stands.
  const read = (ref: { type: "friendly"; unit: number } | { type: "enemy"; position: At }) =>
    ref.type === "friendly"
      ? { army: "red", kind: kinds.get(`#${ref.unit}`) }
      : { army: "blue", kind: kinds.get(ref.position.join()) };
  const turn: Army = isPlayers(before.turn.active_player) ? "red" : "blue";
  let fell: At | null = null;
  let fight: Record<string, unknown> = {};
  const told = events.map((event): Happening => {
    const about: Record<string, unknown> = { ...event, turn, day: before.turn.day };
    if (event.type === "unit-moved") {
      if (event.unit.type === "friendly") places.set(event.unit.unit, event.to);
      else {
        const kind = kinds.get(event.from.join()) ?? kinds.get(event.to.join());
        if (kind) kinds.set(event.to.join(), kind);
      }
    }
    if (event.type === "unit-appeared") place(event.unit, event.position);
    if (event.type === "unit-changed") place(event.state);
    if (event.type === "combat-engaged") {
      const [by, to] = [read(event.attacker), read(event.defender)];
      fight = { by: by.army, byKind: by.kind, to: to.army, toKind: to.kind };
      Object.assign(about, fight);
    } else if ("unit" in event) {
      const { army, kind } = read("ref" in event.unit ? event.unit.ref : event.unit);
      Object.assign(about, { of: army, kind });
      // What was lost in a fight was lost to the other side of it.
      if (event.type === "unit-removed" && fight.to) {
        about.toKind = fight.to === army ? fight.byKind : fight.toKind;
      }
    }
    if ("position" in event) about.at = event.position.join();
    if (event.type === "tile-changed") about.left = event.tile.capture_points;
    if (event.type === "unit-removed" && event.unit.type === "friendly") {
      if (event.reason !== "units-joined") fell = places.get(event.unit.unit) ?? fell;
    }
    return about;
  });
  return { events: told, fell };
}

const isOne = (value: unknown, wanted: unknown) =>
  wanted === undefined || (Array.isArray(wanted) ? wanted.includes(value) : value === wanted);

/** Whether a condition is true, of the board as the player sees it and what they saw happen. */
export function holds(
  when: Condition,
  standing: Pick<Standing, "board" | "happened">,
  doing?: Doing,
): boolean {
  const { board, happened } = standing;
  if (board === null) return false;
  const checks: boolean[] = [];
  if (when.all) checks.push(when.all.every((part) => holds(part, standing, doing)));
  if (when.any) checks.push(when.any.some((part) => holds(part, standing, doing)));
  if (when.day !== undefined) {
    checks.push(isPlayers(board.turn.active_player) && board.turn.day >= when.day);
  }
  if (when.goal) checks.push(happened.some(({ id, type }) => type === "goal" && id === when.goal));
  const tally = tallyOf(when, standing);
  if (tally) checks.push(tally.done >= tally.of);
  if (when.broken) {
    const open = when.broken.filter((at) => tileAt(board, at)?.terrain === "plain");
    checks.push(open.length >= (when.atLeast ?? when.broken.length));
  }
  if (when.units) {
    const found = unitsOf(board, when.units).length;
    checks.push(found >= (when.min ?? 0) && found <= (when.max ?? Infinity));
  }
  if (when.power) checks.push(board.players[PLAYER]?.power_state.type === when.power);
  if (when.doing) checks.push(doing !== undefined && isDoing(board, when.doing, doing));
  return checks.every(Boolean);
}

/** How many of what a condition counts there are, and how many it wants. */
export function tallyOf(
  { atLeast, own, seen, times = 1 }: Condition,
  { board, happened }: Pick<Standing, "board" | "happened">,
): { done: number; of: number } | null {
  if (own) {
    const done = own.filter((at) => board && isPlayers(tileAt(board, at)?.owner)).length;
    return { done, of: atLeast ?? own.length };
  }
  if (!seen) return null;
  const wanted = Object.entries(seen);
  const done = happened.filter((event) => wanted.every(([key, value]) => isOne(event[key], value)));
  // An enemy is known only by its tile, where another may stand later.
  const counted = new Set(
    done.map((event) => {
      const unit = event.unit as ObservedUnitRef | undefined;
      return unit?.type === "friendly" ? unit.unit : event;
    }),
  );
  return { done: counted.size, of: times };
}

/** How far a goal has come, over all the parts of it that can be counted. */
export function progressOf(
  { when }: Goal,
  standing: Standing,
): { done: number; of: number } | null {
  const counts = [when, ...(when?.all ?? [])].flatMap((part) => {
    if (!part) return [];
    const { min, units } = part;
    const found = units && min && standing.board ? unitsOf(standing.board, units).length : 0;
    return tallyOf(part, standing) ?? (min ? { done: found, of: min } : []);
  });
  const of = counts.reduce((sum, count) => sum + count.of, 0);
  const done = counts.reduce((sum, count) => sum + Math.min(count.done, count.of), 0);
  return of > 1 ? { done, of } : null;
}

const tileAt = (board: Observation, [x, y]: At) => board.board.tiles[y]?.[x];

function unitsOf(board: Observation, wanted: NonNullable<Condition["units"]>) {
  return board.units.filter(({ hp, kind, location, owner }) => {
    if (!isOne(kind, wanted.kind) || isPlayers(owner) !== (wanted.army === "red")) return false;
    if (wanted.in) {
      if (location.type !== "board") return false;
      const [x, y] = location.position;
      const [left, top, right, bottom] = wanted.in;
      if (x < left || y < top || x > right || y > bottom) return false;
    }
    if (wanted.aboard) {
      const carrier = location.type === "cargo" ? location.transport : null;
      const isAboard = board.units.some(
        ({ kind, ref }) =>
          kind === wanted.aboard && ref.type === "friendly" && ref.unit === carrier,
      );
      if (!isAboard) return false;
    }
    const points = typeof hp === "number" ? hp : hp === "hidden" ? 0 : hp.displayed * 10;
    return points >= (wanted.hp ?? 0);
  });
}

function isDoing(
  board: Observation,
  wanted: NonNullable<Condition["doing"]>,
  { menu, refused, unit }: Doing,
): boolean {
  const found = unit && board.units.find(({ location }) => isAt(location, unit.position));
  if (!unit || !found || !isPlayers(found.owner) || !isOne(unit.unit, wanted.kind)) return false;
  const stop = menu?.stop ?? unit.position;
  const away = (to: At) => Math.abs(to[0] - stop.x) + Math.abs(to[1] - stop.y);
  const aboard = (boat: Observation["units"][number]) =>
    board.units.filter(
      ({ location }) =>
        location.type === "cargo" &&
        boat.ref.type === "friendly" &&
        location.transport === boat.ref.unit,
    ).length;
  const checks: boolean[] = [];
  if (wanted.lacks) {
    checks.push(menu !== null && !menu.orders.some((order) => isOne(order, wanted.lacks)));
  }
  if (wanted.moved !== undefined) {
    checks.push(wanted.moved === !same([stop.x, stop.y], [unit.position.x, unit.position.y]));
  }
  if (wanted.foe) {
    const [least, most] = wanted.foe;
    checks.push(
      board.units.some(({ location, owner }) => {
        if (isPlayers(owner) || location.type !== "board") return false;
        return away(location.position) >= least && away(location.position) <= most;
      }),
    );
  }
  if (wanted.on) {
    const tile = tileAt(board, [stop.x, stop.y]);
    checks.push(tile?.capture_points !== undefined && !isPlayers(tile.owner));
  }
  if (wanted.refused) {
    const boat = board.units.find(
      ({ kind, location, owner }) =>
        kind === "black-boat" && isPlayers(owner) && refused !== null && isAt(location, refused),
    );
    const takes = unit.unit === "infantry" || unit.unit === "mech";
    checks.push(boat !== undefined && (aboard(boat) === 2 || !takes));
  }
  return checks.every(Boolean);
}

const isAt = (location: Observation["units"][number]["location"], { x, y }: Tile) =>
  location.type === "board" && same(location.position, [x, y]);

/** Where the last thing the player saw happened, or the middle of the ground. */
export function lastTile({ board, happened }: Standing): At {
  const at = happened.findLast((event) => typeof event.at === "string")?.at;
  if (at) return String(at).split(",").map(Number) as unknown as At;
  return [(board?.board.width ?? 0) >> 1, (board?.board.height ?? 0) >> 1];
}
