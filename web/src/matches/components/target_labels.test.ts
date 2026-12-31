import { describe, expect, it } from "vitest";
import { clearCorner, placeLabels, type LabelBox } from "#/matches/components/target_labels.ts";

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

describe("placeLabels", () => {
  it("keeps each label off every target and every other label", () => {
    const targets = [tile(5, 4), tile(7, 3), tile(5, 7)];
    const labels = placeLabels(targets, [PLATE, LABEL, LABEL], 0, SURFACE, []).filter(
      (label) => label !== null,
    );
    expect(labels).toHaveLength(3);
    for (const [index, label] of labels.entries()) {
      for (const target of targets) expect(isApart(label, asBox(target))).toBe(true);
      for (const other of labels.slice(index + 1)) expect(isApart(label, other)).toBe(true);
    }
  });

  it("covers a unit before another label, where a crowd leaves room for neither", () => {
    const crowd = [
      [9, 5],
      [8, 4],
      [9, 4],
      [8, 5],
      [10, 5],
      [8, 6],
      [9, 6],
      [8, 7],
    ] as const;
    const friends = [
      [6, 4],
      [4, 5],
      [5, 5],
      [6, 5],
      [6, 6],
      [9, 3],
    ] as const;
    const targets = crowd.map(([x, y]) => tile(x, y));
    const sizes = crowd.map((_, index) => (index === 0 ? PLATE : { width: 74, height: 28 }));
    const surface = { width: 772, height: 900 };
    const labels = placeLabels(
      targets,
      sizes,
      0,
      surface,
      friends.map(([x, y]) => tile(x, y)),
    );
    for (const [index, label] of labels.entries()) {
      for (const other of labels.slice(index + 1)) expect(isApart(label!, other!)).toBe(true);
    }
  });

  it("keeps the plate on the board and off the route, at every corner", () => {
    for (const [x, y] of [
      [0, 0],
      [12, 0],
      [0, 9],
      [12, 9],
    ] as const) {
      const beside = tile(x === 0 ? 1 : x - 1, y);
      const [plate] = placeLabels([tile(x, y)], [PLATE], 0, SURFACE, [], [beside]);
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
      placeLabels([tile(5, 4)], [LABEL], undefined, SURFACE, friends, [route])[0]!;
    const crowded = [...units, corner];
    for (const unit of crowded) expect(isApart(place(crowded), asBox(unit))).toBe(true);
    for (const taken of [...units, route]) {
      expect(isApart(place(units), asBox(taken))).toBe(true);
    }
  });

  it("gives the target aimed at the spot two of them want", () => {
    // Each fits best between the two: above the lower, and below the upper.
    const rivals = [tile(5, 2), tile(5, 0)];
    const best = rivals.map((rival) => placeLabels([rival], [LABEL], 0, SURFACE, rivals)[0]);
    for (const aimed of [0, 1]) {
      const labels = placeLabels(rivals, [LABEL, LABEL], aimed, SURFACE, []);
      expect(labels[aimed]).toEqual(best[aimed]);
      expect(labels[1 - aimed]).not.toEqual(best[1 - aimed]);
    }
  });

  it("gives every target on the board a place, however crowded", () => {
    const wide = { width: 600, height: 24 };
    const crowd = [tile(5, 4), tile(5, 3), tile(5, 5), tile(2, 4), tile(9, 4)];
    const sizes = crowd.map(() => wide);
    expect(placeLabels(crowd, sizes, undefined, SURFACE, [])).not.toContain(null);
    expect(placeLabels([tile(-3, 2)], [LABEL], undefined, SURFACE, [])).toEqual([null]);
  });

  it("covers another unit before the one in hand", () => {
    const [target, inHand] = [tile(5, 5), tile(5, 6)];
    const others = [tile(5, 4), tile(4, 5), tile(6, 5), tile(4, 4), tile(6, 4)];
    const [label] = placeLabels(
      [target],
      [LABEL],
      undefined,
      SURFACE,
      [...others, inHand],
      [],
      inHand,
    );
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
