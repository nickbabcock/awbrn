import { describe, expect, it } from "vitest";
import { matchMapName } from "./match_map_name.ts";

describe("matchMapName", () => {
  const startedUnder = { metadata: { name: "a name to take down" } };

  it("prefers the catalog entry over the name stored at the match's start", () => {
    expect(matchMapName({ name: "Hidden map" }, startedUnder)).toBe("Hidden map");
  });

  it("falls back to the board's copy until the entry loads", () => {
    expect(matchMapName(undefined, startedUnder)).toBe("a name to take down");
    expect(matchMapName(undefined, null)).toBeNull();
  });
});
