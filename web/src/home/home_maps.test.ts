import { describe, expect, it } from "vitest";
import type { MapCatalogEntry, MapRank } from "#/maps/schemas.ts";
import { duelMaps } from "./home_maps.ts";

function map(
  mapId: string,
  rank: MapRank,
  playerCount: number,
  width: number,
  height: number,
): MapCatalogEntry {
  return {
    mapId,
    revision: 1,
    name: mapId,
    author: "someone",
    authorUserId: null,
    playerCount,
    rank,
    tags: [],
    width,
    height,
    origin: null,
    screenshot: { small: "", full: "" },
    addedAt: "2026-01-01T00:00:00.000Z",
    hiddenAt: null,
  };
}

describe("duelMaps", () => {
  it("leads with the strongest duel nearest 20 by 20, then the rest in order", () => {
    const maps = [
      map("ffa-s", "S", 4, 20, 20),
      map("big-s", "S", 2, 30, 30),
      map("near-s", "S", 2, 21, 19),
      map("a", "A", 2, 20, 20),
    ];
    expect(duelMaps(maps).map((entry) => entry.mapId)).toEqual(["near-s", "big-s", "a"]);
  });

  it("offers nothing when no duel is ranked", () => {
    expect(duelMaps([map("ffa", "B", 4, 20, 20)])).toEqual([]);
  });
});
