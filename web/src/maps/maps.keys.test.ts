import { describe, expect, it } from "vitest";
import { isMapPageKey, mapKeys } from "./maps.keys.ts";

describe("isMapPageKey", () => {
  it("picks a map's own page, whose answer turns on who asks", () => {
    expect(isMapPageKey(mapKeys.map("300dqc954qeh"))).toBe(true);
  });

  it("leaves the catalog, revisions, entries and the quota alone", () => {
    expect(isMapPageKey(mapKeys.catalog("current"))).toBe(false);
    expect(isMapPageKey(mapKeys.entry("300dqc954qeh", 1))).toBe(false);
    expect(isMapPageKey(mapKeys.revision("300dqc954qeh", 1))).toBe(false);
    expect(isMapPageKey(mapKeys.quota(true))).toBe(false);
  });
});
