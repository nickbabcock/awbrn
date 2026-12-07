import { describe, expect, it } from "vitest";
import { editorFixture, fixtureDrain } from "../../../../test/draw_list_fixture.ts";
import { applyDrawFrame, ModelBackend } from "./applier.ts";
import type { DrawBackend } from "./applier.ts";

describe("applyDrawFrame", () => {
  it("replays Rust's frames into the model Rust ended on", () => {
    const model = new ModelBackend();
    for (const frame of editorFixture.frames) {
      const { drain, memory } = fixtureDrain(frame);
      applyDrawFrame(drain, memory, model);
    }
    const expected = editorFixture.model;
    const nodes = Object.fromEntries([...model.nodes].map(([id, w]) => [id, [...w]]));
    expect(nodes).toEqual(expected.nodes);
    expect(Object.fromEntries(model.textures)).toEqual(expected.textures);
    expect(model.view).toEqual(expected.view);
    expect(model.globals).toEqual(expected.globals);
  });

  it("applies changes in order, then upserts, then ends the frame", () => {
    const calls: string[] = [];
    const record =
      (name: string) =>
      (...args: unknown[]) =>
        calls.push(`${name} ${args.map((a) => (typeof a === "object" ? "{}" : a)).join(" ")}`);
    const backend: DrawBackend = {
      reset: record("reset"),
      registerTextureKey: record("textureKey"),
      registerTexturePixels: record("texturePixels"),
      removeTexture: record("textureRemove"),
      removeNode: record("remove"),
      upsertNode: (id, node) => calls.push(`upsert ${id} z=${node.z}`),
      setView: record("view"),
      setGlobals: record("globals"),
      endFrame: record("end"),
    };
    // Two nodes made here, at depths of the test's own choosing, so the
    // fixture's order and the decoder's reading are not what is checked. The
    // z word is found from the layout Rust wrote, not the decoder's table.
    const [snapshot] = editorFixture.frames;
    const zWord = editorFixture.layout.fields.find((field) => field.name === "z")!.word;
    const at = (z: number) => {
      const words = [...snapshot.nodes[0]];
      words[zWord] = new Uint32Array(Float32Array.of(z).buffer)[0];
      return words;
    };
    const { drain, memory } = fixtureDrain({
      ...snapshot,
      changed: [1, 0],
      nodes: [at(2), at(10)],
    });
    applyDrawFrame(drain, memory, backend);
    // The sheets the snapshot registers, in the order it gives them.
    const sheets = snapshot.changes.flatMap((change) =>
      change.type === "textureKey"
        ? [`textureKey ${change.id} ${change.key} ${change.filter}`]
        : [],
    );
    expect(sheets).not.toHaveLength(0);
    expect(calls).toEqual([
      "reset ",
      ...sheets,
      "view {}",
      "globals {}",
      "upsert 1 z=2",
      "upsert 0 z=10",
      "end ",
    ]);
  });
});

describe("ModelBackend", () => {
  it("rejects what the protocol rules out", () => {
    const model = new ModelBackend();
    expect(() => model.removeNode(0)).toThrow(/never sent/);
    expect(() => model.removeTexture(1)).toThrow(/never sent/);
    expect(() => model.registerTexturePixels(1, 2, 2, "linear", new Uint8Array(4))).toThrow(
      /bytes/,
    );
    model.registerTextureKey(1, "textures/ui.png", "nearest");
    expect(() => model.registerTextureKey(1, "textures/ui.png", "nearest")).toThrow(/twice/);
  });

  it("hashes pixels as the Rust model does", () => {
    const model = new ModelBackend();
    model.registerTexturePixels(3, 0, 0, "linear", new Uint8Array());
    model.registerTexturePixels(4, 1, 1, "linear", Uint8Array.from([97, 0, 0, 0]));
    expect(model.textures.get(3)).toMatchObject({ hash: "cbf29ce484222325" });
    expect(model.textures.get(4)).toMatchObject({ hash: "ac804b820e4fe984" });
  });
});
