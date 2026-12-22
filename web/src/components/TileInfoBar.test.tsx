import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ReachBlock } from "#/components/TileInfoBar.tsx";
import type { HoveredTile, InspectedUnitReadout } from "#/wasm/awbrn_wasm.js";
import { textOf } from "../../test/markup.ts";

const reach = {
  unit: "tank",
  name: "Tank",
  factionCode: "os",
  position: { x: 4, y: 2 },
  movement: 6,
  moved: false,
} as InspectedUnitReadout;

const reachOver = (tile: { x: number; y: number } | null) =>
  textOf(renderToStaticMarkup(<ReachBlock reach={reach} tile={tile as HoveredTile | null} />));

describe("the reach of the selected unit", () => {
  it("names the unit wherever the tile above it is not the unit's own", () => {
    expect(reachOver({ x: 4, y: 2 })).not.toContain("Tank");
    expect(reachOver({ x: 2, y: 4 })).toContain("Tank");
    expect(reachOver({ x: 4, y: 3 })).toContain("Tank");
    expect(reachOver(null)).toContain("Tank");
  });
});
