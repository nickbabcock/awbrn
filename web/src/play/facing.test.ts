import { describe, expect, it } from "vitest";
import { facing } from "./facing.ts";

const table = (count: number, out: number[] = []) =>
  Array.from({ length: count }, (_, slotIndex) => ({
    slotIndex,
    outcome: out.includes(slotIndex) ? ("loss" as const) : null,
  }));
const slots = (result: ReturnType<typeof facing>) => [
  result.near?.slotIndex,
  result.far?.slotIndex,
  result.others.map((seat) => seat.slotIndex),
];

describe("facing", () => {
  it("faces the enemy who moves next, or the one moving now", () => {
    const seats = table(4).reverse();
    expect(slots(facing({ activeSlot: 2, ownSlots: [2], seats }))).toEqual([2, 3, [0, 1]]);
    expect(slots(facing({ activeSlot: 1, ownSlots: [2], seats }))).toEqual([2, 1, [3, 0]]);
  });

  it("skips armies out of the match and the viewer's own side", () => {
    expect(slots(facing({ activeSlot: 0, ownSlots: [0], seats: table(3, [1]) }))).toEqual([
      0,
      2,
      [],
    ]);
    expect(
      slots(facing({ activeSlot: 0, ownSlots: [0], seats: table(4), teams: [1, 1, 2, 2] })),
    ).toEqual([0, 2, [1, 3]]);
  });

  it("faces the next seat when one player holds them all", () => {
    expect(slots(facing({ activeSlot: 1, ownSlots: [0, 1], seats: table(2) }))).toEqual([1, 0, []]);
  });
});
