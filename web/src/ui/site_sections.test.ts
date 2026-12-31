import { describe, expect, it } from "vitest";
import { sectionForPath } from "./site_sections.ts";

describe("sectionForPath", () => {
  it.each([
    ["/", "play", undefined],
    ["/matches", "play", "lobbies"],
    ["/matches/abc", "play", "lobbies"],
    ["/matches/new", "new", undefined],
    ["/my/history/", "mine", undefined],
    ["/maps/abc", "maps", "maps"],
    ["/learn", "learn", "learn"],
    ["/planner", "plan", "plan"],
    ["/about", undefined, undefined],
  ])("lights %s for a player and a visitor", (path, player, visitor) => {
    expect(sectionForPath(path, true)?.id).toBe(player);
    expect(sectionForPath(path, false)?.id).toBe(visitor);
  });
});
