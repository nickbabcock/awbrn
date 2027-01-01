import { describe, expect, it } from "vitest";
import { clearCorner, placeLabel, type LabelBox } from "#/matches/components/target_labels.ts";

const SURFACE = { width: 640, height: 480 };
const SIZE = 48;
const tile = (x: number, y: number) => ({ left: x * SIZE, top: y * SIZE, size: SIZE });
const PLATE = { width: 144, height: 92 };
const LABEL = { width: 130, height: 24 };

const isApart = (a: LabelBox, b: LabelBox) =>
  a.left + a.width <= b.left ||
  b.left + b.width <= a.left ||
  a.top + a.height <= b.top ||
  b.top + b.height <= a.top;
const asBox = ({ left, top, size }: ReturnType<typeof tile>) => ({
  left,
  top,
  width: size,
  height: size,
});

describe("placeLabel", () => {
  it("keeps the plate on the board and off the route, at every corner", () => {
    for (const [x, y] of [
      [0, 0],
      [12, 0],
      [0, 9],
      [12, 9],
    ] as const) {
      const beside = tile(x === 0 ? 1 : x - 1, y);
      const plate = placeLabel(tile(x, y), PLATE, SURFACE, [], [beside]);
      expect(plate!.left).toBeGreaterThanOrEqual(0);
      expect(plate!.top).toBeGreaterThanOrEqual(0);
      expect(plate!.left + plate!.width).toBeLessThanOrEqual(SURFACE.width);
      expect(plate!.top + plate!.height).toBeLessThanOrEqual(SURFACE.height);
      expect(isApart(plate!, asBox(tile(x, y)))).toBe(true);
      expect(isApart(plate!, asBox(beside))).toBe(true);
    }
  });

  it("covers the route before it covers a unit, and neither where a spot is free", () => {
    const route = tile(6, 4);
    const corner = tile(6, 5);
    const units = [tile(4, 3), tile(5, 3), tile(6, 3), tile(4, 4), tile(4, 5), tile(5, 5)];
    const place = (friends: typeof units) =>
      placeLabel(tile(5, 4), LABEL, SURFACE, friends, [route])!;
    const crowded = [...units, corner];
    for (const unit of crowded) expect(isApart(place(crowded), asBox(unit))).toBe(true);
    for (const taken of [...units, route]) {
      expect(isApart(place(units), asBox(taken))).toBe(true);
    }
  });

  it("has a place however crowded, but none for a target off the board", () => {
    const crowd = [tile(5, 3), tile(5, 5), tile(2, 4), tile(9, 4)];
    expect(placeLabel(tile(5, 4), { width: 600, height: 24 }, SURFACE, crowd)).not.toBeNull();
    expect(placeLabel(tile(-3, 2), LABEL, SURFACE, [])).toBeNull();
  });

  it("covers another unit before the one in hand", () => {
    const [target, inHand] = [tile(5, 5), tile(5, 6)];
    const others = [tile(5, 4), tile(4, 5), tile(6, 5), tile(4, 4), tile(6, 4)];
    const label = placeLabel(target, LABEL, SURFACE, [...others, inHand], [], inHand);
    expect(isApart(label!, asBox(inHand))).toBe(true);
  });
});

describe("clearCorner", () => {
  const corner = (...kept: LabelBox[]) => clearCorner({ width: 144, height: 46 }, SURFACE, kept);
  const topLeft = asBox(tile(0, 0));
  const topRight = asBox(tile(12, 0));

  it("stands at the top left, and leaves only what it would cover", () => {
    expect(corner(asBox(tile(6, 5)))).toBe(0);
    expect(corner(topLeft)).toBe(1);
    expect(corner(topLeft, topRight)).toBe(2);
  });

  it("covers the least where every corner is taken", () => {
    expect(corner({ left: 0, top: 0, width: 640, height: 470 })).toBe(2);
  });
});
