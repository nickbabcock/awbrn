import { expect, it } from "vitest";
import { coRoster } from "#/co_roster.ts";
import { getCoFullArt } from "./co_full_art.ts";

it("has a full picture of every commander", () => {
  expect(coRoster.filter((co) => getCoFullArt(co.key) === null)).toEqual([]);
});
