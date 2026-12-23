import { describe, expect, it } from "vitest";
import { placeLabels, type LabelBox } from "#/matches/components/target_labels.ts";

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
    const labels = placeLabels(targets, [PLATE, LABEL, LABEL], 0, SURFACE).filter(
      (label) => label !== null,
    );
    expect(labels).toHaveLength(3);
    for (const [index, label] of labels.entries()) {
      for (const target of targets) expect(isApart(label, asBox(target))).toBe(true);
      for (const other of labels.slice(index + 1)) expect(isApart(label, other)).toBe(true);
    }
  });

  it("keeps the plate on the board and off the tiles beside its target, at every corner", () => {
    for (const [x, y] of [
      [0, 0],
      [12, 0],
      [0, 9],
      [12, 9],
    ] as const) {
      const [plate] = placeLabels([tile(x, y)], [PLATE], 0, SURFACE);
      expect(plate!.left).toBeGreaterThanOrEqual(0);
      expect(plate!.top).toBeGreaterThanOrEqual(0);
      expect(plate!.left + plate!.width).toBeLessThanOrEqual(SURFACE.width);
      expect(plate!.top + plate!.height).toBeLessThanOrEqual(SURFACE.height);
      for (const [dx, dy] of [
        [0, 0],
        [1, 0],
        [-1, 0],
        [0, 1],
        [0, -1],
      ] as const) {
        expect(isApart(plate!, asBox(tile(x + dx, y + dy)))).toBe(true);
      }
    }
  });

  it("leaves out a label with no clear place, and one for a target off the board", () => {
    const wide = { width: 600, height: 24 };
    const crowd = [tile(5, 4), tile(5, 3), tile(5, 5), tile(2, 4), tile(9, 4)];
    const labels = placeLabels(
      crowd,
      crowd.map(() => wide),
      undefined,
      SURFACE,
    );
    expect(labels[0]).toBeNull();
    expect(placeLabels([tile(-3, 2)], [LABEL], undefined, SURFACE)).toEqual([null]);
  });
});
