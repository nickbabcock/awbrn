/**
 * The draw list's wire format: what `BevyApp.drain_draw_list` hands over, and
 * how a node lies in wasm memory. `crates/awbrn-client/src/draw_list.rs` is
 * the source of truth; `assertNodeLayout` checks these constants against it.
 */
import type {
  DrawChange,
  DrawGlobals,
  DrawListFrame,
  DrawTarget,
  DrawView,
  NodeLayout,
  TextureFilter,
  TextureKey,
} from "#/wasm/awbrn_wasm.js";

export type {
  DrawChange,
  DrawGlobals,
  DrawListFrame,
  DrawTarget,
  DrawView,
  NodeLayout,
  TextureFilter,
  TextureKey,
};

/** Words in a node: f32 but for `texture` and `flags`, which are u32. */
export const NODE_STRIDE = 22;

/** Each field's first word, from the node's start. */
export const NodeWord = {
  /** Six words: a, b, c, d, tx, ty, as Pixi's `Matrix`. */
  transform: 0,
  z: 6,
  /** Two words; 0×0 is the texture frame's own size. */
  size: 7,
  /** Two words, as a fraction of the size from the top left. */
  anchor: 9,
  /** Four words: x, y, width, height; all zero is the whole texture. */
  source: 11,
  /** Four words, straight-alpha sRGB. */
  tint: 15,
  tileStretch: 19,
  texture: 20,
  flags: 21,
} as const;

export const DrawFlags = {
  VISIBLE: 1,
  /** Mirrors the texels within the node, which stays where it is. */
  FLIP_X: 1 << 1,
  FLIP_Y: 1 << 2,
  /** Repeats the source across the size along x. */
  TILE_X: 1 << 3,
  TILE_Y: 1 << 4,
  /** Draws every texel at full alpha. */
  OPAQUE: 1 << 5,
} as const;

/** One white texel, never registered. */
export const WHITE_TEXTURE = 0;

const expectedFields: [name: string, word: number, words: number, scalar: "f32" | "u32"][] = [
  ["transform", NodeWord.transform, 6, "f32"],
  ["z", NodeWord.z, 1, "f32"],
  ["size", NodeWord.size, 2, "f32"],
  ["anchor", NodeWord.anchor, 2, "f32"],
  ["source", NodeWord.source, 4, "f32"],
  ["tint", NodeWord.tint, 4, "f32"],
  ["tile_stretch", NodeWord.tileStretch, 1, "f32"],
  ["texture", NodeWord.texture, 1, "u32"],
  ["flags", NodeWord.flags, 1, "u32"],
];

/** Throws unless `layout`, from `drawNodeLayout()`, is the one read here. */
export function assertNodeLayout(layout: NodeLayout): void {
  const fields = layout.fields.map((f) => [f.name, f.word, f.words, f.scalar]);
  const flags = Object.fromEntries(layout.flags.map((f) => [f.name, f.bits]));
  const matches =
    layout.stride === NODE_STRIDE &&
    JSON.stringify(fields) === JSON.stringify(expectedFields) &&
    JSON.stringify(flags) === JSON.stringify(DrawFlags);
  if (!matches) {
    throw new Error(`The draw list's node layout changed: ${JSON.stringify(layout)}`);
  }
}

/**
 * One node of a drain, read in place through a cursor that `at` moves, so
 * reading every node allocates nothing. Valid only until the next call into
 * the app.
 */
export class NodeView {
  #base = 0;

  constructor(
    readonly f32: Float32Array,
    readonly u32: Uint32Array,
  ) {}

  /** Moves the view to node `id`. */
  at(id: number): this {
    this.#base = id * NODE_STRIDE;
    return this;
  }

  get a(): number {
    return this.f32[this.#base + NodeWord.transform];
  }
  get b(): number {
    return this.f32[this.#base + NodeWord.transform + 1];
  }
  get c(): number {
    return this.f32[this.#base + NodeWord.transform + 2];
  }
  get d(): number {
    return this.f32[this.#base + NodeWord.transform + 3];
  }
  get tx(): number {
    return this.f32[this.#base + NodeWord.transform + 4];
  }
  get ty(): number {
    return this.f32[this.#base + NodeWord.transform + 5];
  }
  get z(): number {
    return this.f32[this.#base + NodeWord.z];
  }
  get width(): number {
    return this.f32[this.#base + NodeWord.size];
  }
  get height(): number {
    return this.f32[this.#base + NodeWord.size + 1];
  }
  get anchorX(): number {
    return this.f32[this.#base + NodeWord.anchor];
  }
  get anchorY(): number {
    return this.f32[this.#base + NodeWord.anchor + 1];
  }
  get sourceX(): number {
    return this.f32[this.#base + NodeWord.source];
  }
  get sourceY(): number {
    return this.f32[this.#base + NodeWord.source + 1];
  }
  get sourceWidth(): number {
    return this.f32[this.#base + NodeWord.source + 2];
  }
  get sourceHeight(): number {
    return this.f32[this.#base + NodeWord.source + 3];
  }
  /** The tint, straight-alpha sRGB. */
  get tintR(): number {
    return this.f32[this.#base + NodeWord.tint];
  }
  get tintG(): number {
    return this.f32[this.#base + NodeWord.tint + 1];
  }
  get tintB(): number {
    return this.f32[this.#base + NodeWord.tint + 2];
  }
  get tintA(): number {
    return this.f32[this.#base + NodeWord.tint + 3];
  }
  get tileStretch(): number {
    return this.f32[this.#base + NodeWord.tileStretch];
  }
  get texture(): number {
    return this.u32[this.#base + NodeWord.texture];
  }
  get flags(): number {
    return this.u32[this.#base + NodeWord.flags];
  }

  /** Whether every bit of `flag` is set. */
  has(flag: number): boolean {
    return (this.flags & flag) === flag;
  }

  /** The whole texture rather than a part of it. */
  get wholeSource(): boolean {
    return (
      this.sourceX === 0 && this.sourceY === 0 && this.sourceWidth === 0 && this.sourceHeight === 0
    );
  }

  /** The node's words, copied out. */
  words(): Uint32Array {
    return this.u32.slice(this.#base, this.#base + NODE_STRIDE);
  }
}

/** A drain's changed ids and nodes, viewed through `buffer` as it is now. */
export function viewDrawFrame(
  frame: DrawListFrame,
  buffer: ArrayBufferLike,
): { changed: Uint32Array; node: NodeView } {
  const words = frame.nodeCount * NODE_STRIDE;
  return {
    changed: new Uint32Array(buffer, frame.changedPtr, frame.changedLen),
    node: new NodeView(
      new Float32Array(buffer, frame.nodesPtr, words),
      new Uint32Array(buffer, frame.nodesPtr, words),
    ),
  };
}
