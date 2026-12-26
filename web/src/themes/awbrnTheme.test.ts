import { expect, it } from "vitest";
import { factions } from "#/factions.ts";
import { awbrnTheme } from "./awbrnTheme.ts";

it("colors every army", () => {
  const uncolored = factions.filter(
    ({ code }) => !(`--color-faction-${code}-accent` in (awbrnTheme.tokens ?? {})),
  );
  expect(uncolored).toEqual([]);
});
