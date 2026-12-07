import { describe, expect, it } from "vitest";
import { editorFixture } from "../../../../test/draw_list_fixture.ts";
import { assertNodeLayout, DrawFlags, NODE_STRIDE, NodeWord, viewDrawFrame } from "./protocol.ts";

describe("assertNodeLayout", () => {
  it("accepts the layout Rust reports", () => {
    expect(() => assertNodeLayout(editorFixture.layout)).not.toThrow();
  });

  it("rejects a layout that moved", () => {
    const { layout } = editorFixture;
    const longer = { ...layout, stride: NODE_STRIDE + 1 };
    const fields = layout.fields.map((f) => (f.name === "z" ? { ...f, word: 7 } : f));
    const flags = layout.flags.map((f) => (f.name === "OPAQUE" ? { ...f, bits: 64 } : f));
    expect(() => assertNodeLayout(longer)).toThrow(/layout changed/);
    expect(() => assertNodeLayout({ ...layout, fields })).toThrow(/layout changed/);
    expect(() => assertNodeLayout({ ...layout, flags })).toThrow(/layout changed/);
  });
});

describe("viewDrawFrame", () => {
  it("reads ids and nodes in place at their pointers", () => {
    const memory = new ArrayBuffer(512);
    const nodesPtr = 64;
    const f32 = new Float32Array(memory, nodesPtr + NODE_STRIDE * 4, NODE_STRIDE);
    const u32 = new Uint32Array(memory, nodesPtr + NODE_STRIDE * 4, NODE_STRIDE);
    f32.set([1, 2, 3, 4, 5, 6], NodeWord.transform);
    f32[NodeWord.z] = 7.5;
    f32.set([16, 24], NodeWord.size);
    f32.set([0.5, 1], NodeWord.anchor);
    f32.set([32, 48, 16, 24], NodeWord.source);
    f32.set([1, 0.5, 0.25, 0.75], NodeWord.tint);
    f32[NodeWord.tileStretch] = 2;
    u32[NodeWord.texture] = 3;
    u32[NodeWord.flags] = DrawFlags.VISIBLE | DrawFlags.FLIP_Y;
    new Uint32Array(memory, 16, 1)[0] = 1;

    const frame = { changes: [], changedPtr: 16, changedLen: 1, nodesPtr, nodeCount: 2 };
    const { changed, node } = viewDrawFrame(frame, memory);
    expect([...changed]).toEqual([1]);
    node.at(changed[0]);
    expect([node.a, node.b, node.c, node.d, node.tx, node.ty]).toEqual([1, 2, 3, 4, 5, 6]);
    expect([node.z, node.width, node.height, node.anchorX, node.anchorY]).toEqual([
      7.5, 16, 24, 0.5, 1,
    ]);
    expect([node.sourceX, node.sourceY, node.sourceWidth, node.sourceHeight]).toEqual([
      32, 48, 16, 24,
    ]);
    expect([node.tintR, node.tintG, node.tintB, node.tintA]).toEqual([1, 0.5, 0.25, 0.75]);
    expect([node.tileStretch, node.texture, node.flags]).toEqual([2, 3, 5]);
    expect(node.has(DrawFlags.FLIP_Y)).toBe(true);
    expect(node.has(DrawFlags.FLIP_X)).toBe(false);
    expect(node.wholeSource).toBe(false);
    expect(node.words()).toEqual(u32.slice());
    expect(node.at(0).wholeSource).toBe(true);
  });
});
