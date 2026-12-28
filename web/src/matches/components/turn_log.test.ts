import { describe, expect, it } from "vitest";
import {
  actionDay,
  dayLines,
  dayStarts,
  logDays,
  logRuns,
  nextOfRun,
  reviewHeading,
  turnLines,
  turnLogBoundaries,
  withSeenActions,
  type LogBoundary,
} from "./turn_log.ts";
import type { LogLine } from "#/matches/log_line.ts";
import type { UnitKind } from "#/wasm/awbrn_wasm.js";

/** Two seats over two days: seat 0 acts twice and ends, seat 1 acts once and ends. */
const outline: LogBoundary[] = [
  { day: 1, actingSlot: null },
  { day: 1, actingSlot: 0 },
  { day: 1, actingSlot: 0 },
  { day: 1, actingSlot: 0 },
  { day: 1, actingSlot: 1 },
  { day: 2, actingSlot: 1 },
  { day: 2, actingSlot: 0 },
];

describe("turn log", () => {
  it("files the action that ends a day under the day it was taken on", () => {
    expect(actionDay(outline, 5)).toBe(1);
    expect(actionDay(outline, 6)).toBe(2);
    expect(actionDay(outline, 0)).toBe(1);
  });

  it("numbers a day's actions from one", () => {
    const lines = dayLines(outline, 1);
    expect(lines.map((line) => [line.index, line.number, line.actingSlot])).toEqual([
      [1, 1, 0],
      [2, 2, 0],
      [3, 3, 0],
      [4, 4, 1],
      [5, 5, 1],
    ]);
    expect(dayLines(outline, 2).map((line) => line.index)).toEqual([6]);
  });

  it("lists the whole turn a moment is part of, numbered from one", () => {
    const rows = (index: number, skip?: number) =>
      turnLines(outline, index, skip).map((line) => [line.index, line.number, line.day]);
    // Seat 1's turn ends the day it was taken on.
    expect(rows(4)).toEqual([
      [4, 1, 1],
      [5, 2, 1],
    ]);
    expect(rows(2)).toEqual(rows(3));
    expect(rows(2)).toHaveLength(3);
    // On seat 0's second turn, the turn before it.
    expect(rows(6, 0)).toEqual(rows(5));
    expect(rows(6)).toEqual([[6, 1, 2]]);
    // Nothing came before the first turn, or the opening.
    expect(rows(3, 0)).toEqual([]);
    expect(rows(0)).toEqual([]);
  });

  it("lists every turn since the seat's own last one, on its turn", () => {
    const slots = [null, 0, 1, 1, 2, 0];
    const three = slots.map((actingSlot) => ({ day: 1, actingSlot }));
    const rows = (skip: number | null) =>
      turnLines(three, 5, skip).map((line) => [line.index, line.actingSlot]);
    expect(rows(0)).toEqual([
      [2, 1],
      [3, 1],
      [4, 2],
    ]);
    expect(rows(null)).toEqual([[5, 0]]);
  });

  it("makes one row of like actions in a run, and none of a turn's end", () => {
    const tile = { x: 1, y: 1 };
    const fight = (unit: UnitKind, result: "damaged" | "destroyed" = "damaged"): LogLine => ({
      kind: "attacked",
      unit: "tank",
      result,
      target: { isOwn: false, unit, owner: "1" },
      tile,
    });
    const took = (stage: "began" | "done"): LogLine => ({
      kind: "captured",
      stage,
      unit: "infantry",
      property: "city",
      tile,
    });
    const struck = (owner: string, isDestroyed = false): LogLine => ({
      kind: "struck",
      victim: { isOwn: false, unit: "tank", owner },
      isDestroyed,
      tile,
    });
    const built: LogLine = { kind: "built", unit: "tank", tile };
    const acts: [number, LogLine | null][] = [
      [0, null],
      [0, null],
      [0, fight("md-tank")],
      [0, fight("md-tank")],
      [0, fight("tank")],
      [0, fight("tank", "destroyed")],
      [0, took("began")],
      [0, took("began")],
      [0, took("done")],
      [0, built],
      [0, { kind: "endedTurn" }],
      [1, built],
      [1, built],
      [1, struck("0")],
      [1, struck("0")],
      [1, struck("2")],
      [1, struck("2", true)],
    ];
    const day = [
      { day: 1, actingSlot: null },
      ...acts.map(([actingSlot, summary]) => ({ day: 1, actingSlot, summary })),
    ];
    expect(logRuns(dayLines(day, 1)).map((run) => run.map((line) => line.index))).toEqual([
      [1, 2],
      [3, 4],
      [5],
      [6],
      [7, 8],
      [9],
      [10],
      [12, 13],
      [14, 15],
      [16],
      [17],
    ]);
  });

  it("steps through a row press by press, from its first line", () => {
    const run = dayLines(outline, 1).slice(1, 4);
    expect([1, 2, 3, 4].map((index) => nextOfRun(run, index))).toEqual([2, 3, 4, 2]);
  });

  it("lists the days that hold actions", () => {
    expect(logDays(outline)).toEqual([1, 2]);
    expect(logDays([{ day: 1, actingSlot: null }])).toEqual([]);
  });

  it("ticks the boundary where each new day begins", () => {
    expect(dayStarts(outline)).toEqual([5]);
  });
});

describe("a live match's log", () => {
  it("says the action that hands the turn on ends it, and leaves the rest, and the winning action, unnamed", () => {
    const log = turnLogBoundaries([
      { day: 1, actingSlot: null, activeSlot: 0 },
      { day: 1, actingSlot: 0, activeSlot: 0 },
      { day: 1, actingSlot: 0, activeSlot: 1 },
      { day: 2, actingSlot: 1, activeSlot: 0 },
      { day: 2, actingSlot: 0, activeSlot: null },
    ]);
    expect(log.map((boundary) => boundary.summary?.kind ?? null)).toEqual([
      null,
      null,
      "endedTurn",
      "endedTurn",
      null,
    ]);
    expect(log[2]).toMatchObject({ day: 1, actingSlot: 0 });
  });
});

describe("a review's heading", () => {
  const boundaries: LogBoundary[] = [
    { day: 1, actingSlot: null },
    { day: 1, actingSlot: 0 },
    { day: 1, actingSlot: 1 },
    { day: 2, actingSlot: 1 },
  ];
  const nameOf = (slot: number) => ["Misty", "Ash"][slot] ?? null;

  it("names the day, the army whose action is read, and how far in", () => {
    expect(reviewHeading(boundaries, 2, nameOf, 3)).toBe("Reviewing · Day 1 · Ash · 2/3");
    // The action that ends a day was taken on it.
    expect(reviewHeading(boundaries, 3, nameOf, 3)).toBe("Reviewing · Day 1 · Ash · 3/3");
  });

  it("names no army at the opening", () => {
    expect(reviewHeading(boundaries, 0, nameOf, 3)).toBe("Reviewing · Day 1 · 0/3");
  });
});

describe("a live match's log with the actions this page saw", () => {
  it("says what a seen action was, and leaves a turn's end and an unseen action as they were", () => {
    const live = turnLogBoundaries([
      { day: 1, actingSlot: null, activeSlot: 0 },
      { day: 1, actingSlot: 0, activeSlot: 0 },
      { day: 1, actingSlot: 0, activeSlot: 0 },
      { day: 1, actingSlot: 0, activeSlot: 1 },
    ]);
    const moved: LogLine = { kind: "moved", unit: "infantry", tile: { x: 11, y: 3 } };
    const waited: LogLine = { kind: "waited", unit: "tank", tile: { x: 1, y: 1 } };
    const log = withSeenActions(
      live,
      new Map<number, LogLine>([
        [1, moved],
        [3, waited],
      ]),
    );
    expect(log.map((boundary) => boundary.summary?.kind ?? null)).toEqual([
      null,
      "moved",
      null,
      "endedTurn",
    ]);
    expect(log[1]?.summary).toEqual(moved);
    expect(withSeenActions(live, new Map())).toEqual(live);
  });

  it("says a seat left, over the turn it passed on by leaving", () => {
    const passed: LogBoundary[] = [
      { day: 1, actingSlot: null },
      { day: 1, actingSlot: 0, summary: { kind: "endedTurn" } },
    ];
    for (const kind of ["resigned", "timedOut"] as const) {
      const log = withSeenActions(passed, new Map<number, LogLine>([[1, { kind }]]));
      expect(log[1]?.summary).toEqual({ kind });
    }
  });
});
