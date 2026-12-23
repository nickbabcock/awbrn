import { describe, expect, it } from "vitest";
import {
  advanceAndHold,
  FRONT_LAG,
  frontGround,
  frontKeyframes,
  frontTile,
} from "./moving_front.ts";

const area = { width: 480, height: 336, tile: 48 };

/** The span of x each row of a polygon covers, clipped to the area. */
function rowsOf(polygon: string): [from: number, to: number][] {
  const corners = [...polygon.matchAll(/(-?[\d.]+)px (-?[\d.]+)px/g)].map(
    ([, x, y]) => [Number(x), Number(y)] as const,
  );
  const clip = (x: number) => Math.min(Math.max(x, 0), area.width);
  const half = corners.length / 2;
  return Array.from({ length: half / 2 }, (_, row) => {
    const lead = corners[row * 2]!;
    const trail = corners.at(-1 - row * 2)!;
    expect(trail[1]).toBe(lead[1]);
    return [clip(Math.min(lead[0], trail[0])), clip(Math.max(lead[0], trail[0]))];
  });
}

describe("ground behind a front", () => {
  it.each(["near", "far"] as const)("covers nothing, then everything, from the %s side", (side) => {
    const covered = (front: number) =>
      rowsOf(frontGround(area, side, front)).map(([from, to]) => to - from);
    expect(new Set(covered(0))).toEqual(new Set([0]));
    expect(new Set(covered(10 + FRONT_LAG))).toEqual(new Set([area.width]));
    const [from, to] = rowsOf(frontGround(area, side, 4))[0]!;
    expect([from, to]).toEqual(side === "near" ? [0, 192] : [288, 480]);
  });

  it("stands in whole tiles, whichever row", () => {
    for (const [, to] of rowsOf(frontGround(area, "near", 6))) expect(to % 48).toBe(0);
  });

  it("is a band of its depth when it only passes", () => {
    const rows = rowsOf(frontGround(area, "near", 8, { depth: 3 }));
    expect(new Set(rows.map(([from, to]) => to - from))).toEqual(new Set([144]));
    const past = 10 + FRONT_LAG + 3;
    for (const [from, to] of rowsOf(frontGround(area, "near", past, { depth: 3 }))) {
      expect(from).toBe(to);
    }
  });

  it("steps once for each tile, and stands still while it holds", () => {
    const frames = frontKeyframes(advanceAndHold(12), (front) => String(front));
    expect(frames.map(({ easing }) => easing)).toEqual([
      "steps(12)",
      "linear",
      "steps(12)",
      "linear",
      "linear",
    ]);
  });
});

it("takes the board's own tile, or enough of them to be seen", () => {
  expect(frontTile(3)).toBe(48);
  expect(frontTile(0.5)).toBe(32);
  expect(frontTile(0.75) % 12).toBe(0);
});
