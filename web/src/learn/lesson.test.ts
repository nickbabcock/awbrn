import { describe, expect, it } from "vitest";
import { coRoster } from "#/co_roster.ts";
import type { LessonReport, ObservedEvent, ObservedUnit, UnitKind } from "#/wasm/awbrn_wasm.js";
import {
  ENEMY,
  hear,
  holds,
  marksOf,
  OPENING,
  progressOf,
  startAgain,
  watch,
  type Doing,
  type LessonFile,
} from "./lesson.ts";
import { standingVoices, standingWords } from "./Guide.tsx";
import { LESSONS } from "./lessons.ts";

const red = (unit: number, kind: UnitKind, x: number, y: number, more = {}) =>
  ({
    ref: { type: "friendly", unit },
    kind,
    owner: "0",
    hp: 100,
    fuel: 50,
    action: "ready",
    location: { type: "board", position: [x, y] },
    ...more,
  }) as ObservedUnit;
const blue = (kind: UnitKind, x: number, y: number) =>
  ({
    ref: { type: "enemy", position: [x, y] },
    kind,
    owner: "1",
    hp: { displayed: 10 },
    action: "ready",
    location: { type: "board", position: [x, y] },
  }) as ObservedUnit;

const START = [red(1, "tank", 1, 1), red(2, "infantry", 2, 1), blue("tank", 4, 1)];

/** A report of the board after some events: an open field 6 tiles wide, with a city of nobody's at 0,0. */
function report(
  day: number,
  player: "0" | "1",
  events: unknown[] = [],
  more: Partial<LessonReport> & { units?: ObservedUnit[] } = {},
): LessonReport {
  const { units = START, ...rest } = more;
  const row = Array.from({ length: 6 }, () => ({ terrain: "plain" }));
  return {
    position: 0,
    observation: {
      turn: { day, active_player: player },
      board: { width: 6, height: 2, tiles: [[{ terrain: "city", owner: null }, ...row], row] },
      players: [{ id: "0", power_state: { type: "none" } }],
      units,
    },
    events: events as ObservedEvent[],
    isPlaying: false,
    isPlayerTurn: player === "0",
    outcome: undefined,
    ...rest,
  } as unknown as LessonReport;
}

const line = (text: string) => ({ who: "nell", text });
const LESSON = {
  speaker: "nell",
  marks: [{ unit: 1, tile: [3, 1] }],
  goals: [
    {
      id: "kill",
      text: "",
      when: { seen: { type: "unit-removed", of: "blue", kind: "tank" } },
    },
    {
      id: "hold",
      text: "",
      ask: line("hold it"),
      by: 3,
      when: { day: 3, units: { army: "red" }, min: 2 },
    },
    { id: "hq", text: "" },
  ],
  moments: [
    { id: "open", when: { start: true }, say: [[line("open")]] },
    { id: "met", when: { goal: "kill" }, say: [[line("met")]] },
    {
      id: "fell",
      when: { seen: { type: "unit-removed", of: "red" } },
      say: [[line("fell")], [line("fell again")]],
    },
    {
      id: "far",
      when: { doing: { kind: "tank", lacks: "Fire", moved: true, foe: [2, 3] } },
      say: [[line("far")]],
    },
    { id: "late-hold", say: [[line("late")]] },
    { id: "lost-match", say: [[line("lost")], [line("lost again")]] },
    { id: "win", say: [[line("captured")]] },
    { id: "win-rout", say: [[line("routed")]] },
    { id: "gloat", say: [[{ who: "olaf", text: "ha" }]] },
  ],
} as unknown as LessonFile;

const removed = (unit: unknown, reason = "combat") => ({ type: "unit-removed", unit, reason });
const TANK_AT = (x: number) => ({ type: "enemy", position: [x, 1] });
const texts = ({ log }: { log: readonly (readonly { text: string }[])[] }) =>
  log.filter(({ length }) => length > 0).map((lines) => lines.map(({ text }) => text).join("+"));

describe("a lesson's reports", () => {
  const opened = hear(LESSON, OPENING, report(1, "0"));
  // The enemy is known only by where it stands, so its kind is followed from tile to tile.
  const killed = hear(
    LESSON,
    opened,
    report(1, "0", [
      { type: "unit-moved", unit: TANK_AT(4), from: [4, 1], to: [3, 1] },
      removed(TANK_AT(3)),
    ]),
  );
  const morning = (day: number, events: unknown[], more = {}) => report(day, "0", events, more);
  const turn = { type: "player-changed", player: "0", reason: "turn" };

  it("meets the goals in order and speaks one moment a report, never in the enemy's turn", () => {
    expect(texts(opened)).toEqual(["open"]);
    expect([killed.met, texts(killed)]).toEqual([1, ["open", "met"]]);

    const enemyKills = hear(
      LESSON,
      killed,
      report(1, "1", [removed({ type: "friendly", unit: 2 })]),
    );
    expect(texts(enemyKills)).toEqual(["open", "met"]);
    expect(texts(hear(LESSON, enemyKills, morning(2, [turn])))).toEqual(["open", "met", "fell"]);
  });

  it("goes on to the next goal once a goal's day has passed", () => {
    const few = { units: [red(1, "tank", 1, 1)] };
    expect(texts(hear(LESSON, killed, morning(3, [turn], few)))).toEqual(["open", "met"]);
    const late = hear(LESSON, killed, morning(4, [turn], few));
    expect([late.end, late.met, texts(late).at(-1)]).toEqual([null, 2, "late"]);
    expect(holds({ goal: "hold" }, late)).toBe(false);
    // The one that takes its place may be met already.
    const [kill, hold] = LESSON.goals;
    const last = { ...LESSON, goals: [kill!, hold!, { ...kill!, id: "again" }] };
    const won = hear(last, killed, morning(4, [turn], few));
    expect([won.end, texts(won).at(-1)]).toEqual(["won", "captured"]);
  });

  it("is lost with the match, in other words the next time", () => {
    const loss = report(2, "1", [removed({ type: "friendly", unit: 2 })], { outcome: "lost" });
    const lost = hear(LESSON, killed, loss);
    expect([lost.end, texts(lost).at(-1)]).toEqual(["lost", "lost+ha"]);
    const back = startAgain(LESSON, killed, lost);
    expect([back.end, back.met]).toEqual([null, 1]);
    expect(texts(hear(LESSON, back, loss)).at(-1)).toBe("lost again");
  });

  it("is won with the match, whatever goal is open, and says how", () => {
    const won = { outcome: "won" } as const;
    const captured = hear(
      LESSON,
      opened,
      report(2, "0", [{ type: "tile-changed", position: [0, 0], tile: {} }], won),
    );
    expect([captured.end, captured.met, texts(captured).at(-1)]).toEqual(["won", 3, "captured"]);
    const routed = hear(LESSON, opened, report(2, "0", [removed(TANK_AT(4))], won));
    expect(texts(routed).at(-1)).toBe("routed");
  });

  it("asks for the open goal again on a new day that brings no words", () => {
    const evening = hear(LESSON, killed, report(1, "1", [turn]));
    expect(standingWords(evening).near).toEqual([line("met")]);
    const quiet = hear(LESSON, evening, morning(2, [turn]));
    expect(standingVoices(quiet)).toEqual([line("hold it")]);
  });

  it("marks the first order, then where a unit was lost until the turn ends", () => {
    const idle: Doing = { menu: null, refused: null, unit: null };
    const inHand = { unit: "tank", position: { x: 1, y: 1 } } as const;
    expect(marksOf(LESSON, opened, idle)).toEqual([{ tile: [1, 1] }]);
    expect(marksOf(LESSON, opened, { ...idle, unit: inHand })).toEqual([{ tile: [3, 1] }]);
    // One to fire from where it stands is marked until it is in hand.
    const still = { ...LESSON, marks: [{ unit: 1, tile: [1, 1] }] } as LessonFile;
    expect(marksOf(still, opened, idle)).toEqual([{ tile: [1, 1] }]);
    expect(marksOf(still, opened, { ...idle, unit: inHand })).toEqual([]);

    const without = { units: [START[0]!, START[2]!] };
    const loss = [removed({ type: "friendly", unit: 2 })];
    const lost = hear(LESSON, killed, report(1, "0", loss, without));
    const mark = { tile: [2, 1], isLoss: true };
    expect(marksOf(LESSON, lost, idle)).toEqual([mark]);
    expect(marksOf(LESSON, hear(LESSON, lost, report(1, "1", [turn])), idle)).toEqual([]);
    expect(marksOf(LESSON, startAgain(LESSON, killed, lost), idle)).toEqual([]);
  });

  it("marks what the goal is about until the player stands there, and counts all its parts", () => {
    const at = [
      [1, 1],
      [4, 1],
    ] as const;
    const when = {
      all: [
        { own: [[0, 0]] as const, atLeast: 1 },
        { units: { army: "red" }, min: 2 },
        { units: { army: "blue" }, max: 0 },
      ],
    } as const;
    const goal = { id: "two", text: "", ask: line("ask"), at, when };
    const two = { ...LESSON, marks: [], goals: [goal] };
    expect(marksOf(two, opened, { menu: null, refused: null, unit: null })).toEqual([
      { tile: [4, 1] },
    ]);
    expect(progressOf(goal, opened)).toEqual({ done: 2, of: 3 });
  });

  it("counts each of the player's units once, and every enemy lost on one tile", () => {
    const tally = (units: unknown[]) =>
      progressOf(
        { id: "", text: "", ask: line("ask"), when: { seen: { type: "unit-removed" }, times: 3 } },
        { ...opened, happened: units.map((unit) => removed(unit)) } as never,
      )?.done;
    const own = (unit: number) => ({ type: "friendly", unit });
    expect([tally([own(1), own(1), own(2)]), tally([TANK_AT(3), TANK_AT(3)])]).toEqual([2, 2]);
  });

  it("knows who is aboard which kind of boat", () => {
    const boats = [red(7, "black-boat", 5, 1), red(8, "lander", 6, 1)];
    const full = (...transports: number[]) => {
      const cargo = transports.map((transport, slot) =>
        red(9 + slot, "infantry", 0, 0, { location: { type: "cargo", transport, slot } }),
      );
      const { observation: board } = report(1, "0", [], { units: [...boats, ...cargo] });
      const when = { units: { army: "red", aboard: "black-boat" }, min: 2 } as const;
      return holds(when, { ...opened, board });
    };
    expect([full(7, 8), full(7, 7)]).toEqual([false, true]);
  });

  it("tells a unit the boat will not take from one that is only too far away", () => {
    const boat = (id: string, passengers: number) => {
      const cargo = Array.from({ length: passengers }, (_, slot) =>
        red(8 + slot, "infantry", 0, 0, { location: { type: "cargo", transport: 7, slot } }),
      );
      const units = [...START, red(7, "black-boat", 5, 1), ...cargo];
      const standing = { ...opened, board: report(1, "0", [], { units }).observation };
      const [unit, x] = id === "tank" ? (["tank", 1] as const) : (["infantry", 2] as const);
      const inHand = { unit, position: { x, y: 1 } };
      const doing = { menu: null, refused: { x: 5, y: 1 }, unit: inHand };
      return holds({ doing: { refused: "boat" } }, standing, doing);
    };
    expect([boat("tank", 0), boat("infantry", 1), boat("infantry", 2)]).toEqual([
      true,
      false,
      true,
    ]);
  });

  it("speaks to a menu that lacks the order", () => {
    const unit = { unit: "tank", position: { x: 1, y: 1 } } as const;
    const menu = (orders: string[], x: number) => ({
      menu: { orders, stop: { x, y: 1 } },
      refused: null,
      unit,
    });
    expect(texts(watch(LESSON, opened, menu(["Wait"], 2)))).toEqual(["open", "far"]);
    for (const other of [menu(["Fire", "Wait"], 2), menu(["Wait"], 1), menu(["Wait"], 5)]) {
      expect(texts(watch(LESSON, opened, other))).toEqual(["open"]);
    }
  });
});

it.each(LESSONS.map((lesson) => [lesson.id, lesson] as const))(
  "has all it needs to teach %s",
  (_, lesson) => {
    const { goals, marks, moments, setup } = lesson;
    const ids = moments.map(({ id }) => id);
    const named = [
      "win",
      "exit",
      "lost-match",
      "again",
      ...goals.flatMap(({ by, id }) => (by ? [`late-${id}`] : [])),
    ];
    expect(ids).toEqual(expect.arrayContaining(named));
    expect(new Set(ids).size).toBe(ids.length);

    const spoken = [...goals.map(({ ask }) => ask), ...moments.flatMap(({ say }) => say.flat())];
    const known = coRoster.map(({ key }) => key);
    expect(spoken.filter(({ text, who }) => !text || !known.includes(who))).toEqual([]);
    expect(spoken.filter(({ text }) => text.length > 95)).toEqual([]);
    expect(goals.filter(({ text }) => text.length > 45)).toEqual([]);
    // What one side says at once stands whole on a small laptop.
    const cues = moments.flatMap(({ say }) => say);
    const exit = moments.find(({ id }) => id === "exit")?.say[0] ?? [];
    const wins = ["win", "win-rout"].map((id) => [
      ...(moments.find((moment) => moment.id === id)?.say[0] ?? []),
      ...exit,
    ]);
    const long = [...cues, ...wins].filter((lines) =>
      [true, false].some((isEnemy) => {
        const side = lines.filter(({ who }) => (who === ENEMY) === isEnemy);
        return side.reduce((sum, { text }) => sum + text.length, 0) > 240;
      }),
    );
    expect(long).toEqual([]);

    const units = setup.map.units ?? [];
    for (const { unit, tile } of marks) {
      expect(units[unit - 1]?.faction).toBe("os");
      expect([tile[0] < setup.map.width, tile[1] < setup.map.height]).toEqual([true, true]);
    }
  },
);
