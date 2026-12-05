/**
 * The draw list frames a Rust test drained from a small editor board, and
 * the model it ended on: written by `the_web_applier_fixture_is_up_to_date`
 * in crates/awbrn-client/tests/scene_baseline/draw_list.rs.
 */
import type { ModelTexture } from "#/engine/render/draw_list/applier.ts";
import { NODE_STRIDE, NodeView } from "#/engine/render/draw_list/protocol.ts";
import type {
  DrawChange,
  DrawGlobals,
  DrawListFrame,
  DrawView,
  NodeLayout,
} from "#/engine/render/draw_list/protocol.ts";
import editor from "./fixtures/draw_list/editor.json";

type PixelsChange = Extract<DrawChange, { type: "texturePixels" }>;

/** A change as JSON carries it: pixels as an array of bytes. */
type FixtureChange =
  | Exclude<DrawChange, PixelsChange>
  | (Omit<PixelsChange, "rgba8"> & { rgba8: number[] });

export interface FixtureFrame {
  changes: FixtureChange[];
  changed: number[];
  /** Each changed node's words, in `changed` order, f32 by their bits. */
  nodes: number[][];
}

export interface DrawListFixture {
  layout: NodeLayout;
  frames: FixtureFrame[];
  model: {
    nodes: Record<string, number[]>;
    textures: Record<string, ModelTexture>;
    view: DrawView | null;
    globals: DrawGlobals | null;
  };
}

export const editorFixture = editor as unknown as DrawListFixture;

/** A node read from its words. */
export function nodeView(words: ArrayLike<number>): NodeView {
  const u32 = Uint32Array.from(words);
  return new NodeView(new Float32Array(u32.buffer), u32);
}

/**
 * `frame` as a drain leaves it in a fresh wasm memory: the changed ids and
 * then every node up to the highest changed id, with the nodes not changed
 * holding junk, as stale slots do.
 */
export function fixtureDrain(frame: FixtureFrame): {
  drain: DrawListFrame;
  memory: { buffer: ArrayBuffer };
} {
  const nodeCount = Math.max(-1, ...frame.changed) + 1;
  const changedPtr = 8;
  const nodesPtr = changedPtr + frame.changed.length * 4;
  const memory = new ArrayBuffer(nodesPtr + nodeCount * NODE_STRIDE * 4);
  new Uint32Array(memory, changedPtr, frame.changed.length).set(frame.changed);
  const nodes = new Uint32Array(memory, nodesPtr, nodeCount * NODE_STRIDE).fill(0xffffffff);
  frame.changed.forEach((id, i) => nodes.set(frame.nodes[i], id * NODE_STRIDE));
  const changes = frame.changes.map((change) =>
    change.type === "texturePixels" ? { ...change, rgba8: Uint8Array.from(change.rgba8) } : change,
  );
  return {
    drain: { changes, changedPtr, changedLen: frame.changed.length, nodesPtr, nodeCount },
    memory: { buffer: memory },
  };
}
