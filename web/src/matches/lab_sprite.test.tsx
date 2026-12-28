import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { editorPalette, initSync } from "#/wasm/awbrn_wasm.js";
import { LAB_SPRITE_INDEX } from "./unit_rules.ts";

it("draws the neutral Lab the map editor does", () => {
  initSync({ module: readFileSync(new URL("../wasm/awbrn_wasm_bg.wasm", import.meta.url)) });
  const lab = editorPalette(null).terrain.find((cell) => cell.name === "Lab");
  expect(LAB_SPRITE_INDEX).toBe(lab?.spriteIndex);
});
