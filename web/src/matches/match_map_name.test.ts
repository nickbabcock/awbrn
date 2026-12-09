import { describe, expect, it } from "vitest";
import { matchMapName } from "./match_map_name.ts";

describe("matchMapName", () => {
  const startedUnder = { metadata: { name: "a name to take down" } };

  it("prefers the catalog entry over the name stored at the match's start", () => {
    expect(matchMapName({ name: "Hidden map" }, startedUnder)).toBe("Hidden map");
  });

  it("shows no name until the entry loads, since the map may be hidden", () => {
    expect(matchMapName(undefined, startedUnder)).toBeNull();
    expect(matchMapName(undefined, null)).toBeNull();
  });

  it("falls back to the board's copy when the catalog has no entry", () => {
    expect(matchMapName(null, startedUnder)).toBe("a name to take down");
  });
});
