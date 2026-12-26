import { expect, it } from "vitest";
import { coHomeArmies } from "./co_home.ts";
import { coRoster } from "./co_roster.ts";

it("gives every commander one army", () => {
  const placed = coHomeArmies.flatMap(({ cos }) => cos.map((co) => co.key));
  expect(placed.toSorted()).toEqual(coRoster.map((co) => co.key).toSorted());
});
