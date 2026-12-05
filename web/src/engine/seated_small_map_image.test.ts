import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import map178597 from "../../../assets/maps/178597.json";
import { awbwMapDataSchema } from "#/awbw/schemas.ts";
import { importedMapDocumentSchema } from "#/maps/map_document.ts";
import { importAwbwMapDocument, initSync as initServer } from "#/wasm/awbrn_server.js";
import { initSync as initEngine, seated_small_map } from "#/wasm/awbrn_wasm.js";

/** Node has no `ImageData`: one that keeps what it is given, as a browser's does. */
class KeptImageData {
  constructor(
    readonly data: Uint8ClampedArray,
    readonly width: number,
    readonly height: number,
  ) {}
}

describe("the seated smallmap", () => {
  const wasm = (name: string) => readFileSync(new URL(`../wasm/${name}`, import.meta.url));
  initServer({ module: wasm("awbrn_server_bg.wasm") });
  const engine = initEngine({ module: wasm("awbrn_wasm_bg.wasm") });
  globalThis.ImageData ??= KeptImageData as unknown as typeof ImageData;

  const { document } = importedMapDocumentSchema.parse(
    importAwbwMapDocument(awbwMapDataSchema.parse(map178597)),
  );
  const seats = (first: number, second: number) => [
    { playerId: 0, factionId: first },
    { playerId: 1, factionId: second },
  ];

  it("hands the page pixels of its own, which the engine's next call leaves alone", () => {
    const image = seated_small_map(document, seats(1, 2));
    const drawn = Uint8ClampedArray.from(image.data);
    expect(image.data.buffer).not.toBe(engine.memory.buffer);

    // Other seats, drawn into the memory the first picture was drawn in.
    const other = seated_small_map(document, seats(5, 3));
    expect(other.data).not.toEqual(drawn);
    expect(image.data).toEqual(drawn);
  });
});
