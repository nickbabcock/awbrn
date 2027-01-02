import { readFileSync, writeFileSync } from "node:fs";
import { expect, it } from "vitest";
import type { AwbrnMapDocument } from "#/maps/map_document.ts";
import { initSync, MapRenderer } from "#/wasm/awbrn_server.js";
import { lessonById, REGIONS } from "./lessons.ts";

const read = (path: string) => readFileSync(new URL(path, import.meta.url));

/** The grounds of all nine lessons on one map, with nobody on it. */
function wholeMap(): AwbrnMapDocument {
  const rows = REGIONS.map((ids) => ids.map((id) => lessonById(id)!.setup.map));
  const terrain = rows.flatMap((maps) =>
    Array.from({ length: maps[0]!.height }, (_, y) =>
      maps.flatMap((map) => map.terrain.slice(y * map.width, (y + 1) * map.width)),
    ).flat(),
  );
  const width = rows[0]!.reduce((sum, map) => sum + map.width, 0);
  return { ...rows[0]![0]!, width, height: terrain.length / width, terrain, units: [] };
}

it("has the picture of the ground the lessons are played on", () => {
  initSync({ module: read("../wasm/awbrn_server_bg.wasm") });
  using renderer = new MapRenderer(
    read("../../../assets/textures/tiles.png"),
    read("../../../assets/textures/units.png"),
    read("../../../assets/textures/ui.png"),
    read("../../../assets/data/ui_atlas.json"),
  );
  const png = Buffer.from(renderer.renderFull(wholeMap()));
  // After a change to a lesson's ground: LESSON_MAP=write pnpm vitest run lesson_map
  if (process.env.LESSON_MAP === "write") writeFileSync(new URL("map.png", import.meta.url), png);
  expect(png.equals(read("map.png"))).toBe(true);
});
