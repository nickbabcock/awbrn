import { expect, it } from "vitest";
import { factions } from "#/factions.ts";
import { armyCss } from "#/theme/armies.ts";

it("colors every army", () => {
  expect(Object.keys(armyCss).sort()).toEqual(
    factions.map(({ code }) => `[data-army=${code}]`).sort(),
  );
});
