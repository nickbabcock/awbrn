import { describe, expect, it } from "vitest";
import { editorFixture, nodeView } from "../../../../test/draw_list_fixture.ts";
import { nodeMatrix, prescaledTarget, tiledNode } from "./geometry.ts";
import type { Affine, TiledPlacement } from "./geometry.ts";
import { DrawFlags, NODE_STRIDE, NodeWord } from "./protocol.ts";
import type { NodeView } from "./protocol.ts";

/**
 * The quad's corners in the y-down world: top left, top right, bottom left,
 * bottom right of the node, unflipped, as `corners` in the Rust draw list
 * tests places them (before they flip y back to Bevy's).
 */
function corners(node: NodeView, frameWidth: number, frameHeight: number): [number, number][] {
  const ownSize = node.width === 0 && node.height === 0;
  const w = ownSize ? frameWidth : node.width;
  const h = ownSize ? frameHeight : node.height;
  const { a, b, c, d, tx, ty, anchorX, anchorY } = node;
  return [
    [0, 0],
    [1, 0],
    [0, 1],
    [1, 1],
  ].map(([u, v]) => {
    const x = (u - anchorX) * w;
    const y = (v - anchorY) * h;
    return [a * x + c * y + tx, b * x + d * y + ty];
  });
}

const tiles = DrawFlags.TILE_X | DrawFlags.TILE_Y;

function placement(): TiledPlacement {
  return {
    a: 0,
    b: 0,
    c: 0,
    d: 0,
    tx: 0,
    ty: 0,
    width: 0,
    height: 0,
    tileScaleX: 0,
    tileScaleY: 0,
  };
}

function apply(m: Affine, x: number, y: number): [number, number] {
  return [m.a * x + m.c * y + m.tx, m.b * x + m.d * y + m.ty];
}

/** The node's corners as a sprite with `nodeMatrix` places the frame's. */
function spriteCorners(words: ArrayLike<number>, fw: number, fh: number): [number, number][] {
  const node = nodeView(words);
  const m = nodeMatrix(node, fw, fh, { a: 0, b: 0, c: 0, d: 0, tx: 0, ty: 0 });
  // A flip mirrors the texels inside the quad: texel (0, 0) lands where the
  // unflipped quad's far corner is.
  const u = (x: number) => (node.has(DrawFlags.FLIP_X) ? fw - x : x);
  const v = (y: number) => (node.has(DrawFlags.FLIP_Y) ? fh - y : y);
  return [
    [0, 0],
    [fw, 0],
    [0, fh],
    [fw, fh],
  ].map(([x, y]) => apply(m, u(x), v(y)));
}

function words(fields: Partial<Record<keyof typeof NodeWord, number[]>>): Uint32Array {
  const f32 = new Float32Array(NODE_STRIDE);
  const u32 = new Uint32Array(f32.buffer);
  for (const [name, values] of Object.entries(fields)) {
    const at = NodeWord[name as keyof typeof NodeWord];
    if (name === "texture" || name === "flags") u32.set(values, at);
    else f32.set(values, at);
  }
  return u32;
}

function expectClose(actual: [number, number][], expected: [number, number][]) {
  expect(actual).toHaveLength(expected.length);
  actual.forEach(([x, y], i) => {
    expect(x).toBeCloseTo(expected[i][0], 4);
    expect(y).toBeCloseTo(expected[i][1], 4);
  });
}

describe("nodeMatrix", () => {
  it("places every fixture node where its corners are", () => {
    const nodes = editorFixture.frames.flatMap((frame) => frame.nodes);
    expect(nodes.some((w) => w[NodeWord.flags] & DrawFlags.FLIP_X)).toBe(true);
    for (const w of nodes) {
      const node = nodeView(w);
      if (node.flags & tiles) continue;
      // A whole texture stands in as 16×16 texels.
      const [fw, fh] = node.wholeSource ? [16, 16] : [node.sourceWidth, node.sourceHeight];
      expectClose(spriteCorners(w, fw, fh), corners(node, fw, fh));
    }
  });

  it("rotates, anchors, flips and stretches", () => {
    const [cos, sin] = [Math.cos(0.3), Math.sin(0.3)];
    const cases = [
      words({ transform: [cos, sin, -sin, cos, 3, -5], size: [32, 16], anchor: [0.5, 0.5] }),
      words({ transform: [2, 0, 0, -1, 0, 0], anchor: [0.25, 1], flags: [DrawFlags.FLIP_X] }),
      words({
        transform: [1, 0.5, 0, 1, -7, 2],
        size: [8, 24],
        anchor: [1, 0],
        flags: [DrawFlags.FLIP_X | DrawFlags.FLIP_Y],
      }),
    ];
    for (const w of cases) {
      expectClose(spriteCorners(w, 16, 12), corners(nodeView(w), 16, 12));
    }
  });

  it("draws a node at its own size at the frame's size", () => {
    const w = words({ transform: [1, 0, 0, 1, 10, 20], anchor: [0.5, 0.5] });
    expect(corners(nodeView(w), 16, 8)).toEqual([
      [2, 16],
      [18, 16],
      [2, 24],
      [18, 24],
    ]);
    const m = nodeMatrix(nodeView(w), 16, 8, { a: 0, b: 0, c: 0, d: 0, tx: 0, ty: 0 });
    expect(m).toEqual({ a: 1, b: 0, c: 0, d: 1, tx: 2, ty: 16 });
  });
});

describe("tiledNode", () => {
  /** Where texel `(x, y)` of the frame's repeat `(i, j)` lands in the world. */
  function texel(
    w: ArrayLike<number>,
    fw: number,
    fh: number,
    i: number,
    j: number,
    x: number,
    y: number,
  ) {
    const node = nodeView(w);
    const p = tiledNode(node, fw, fh, placement());
    const local: [number, number] = [(i * fw + x) * p.tileScaleX, (j * fh + y) * p.tileScaleY];
    return apply(p, local[0], local[1]);
  }

  it("covers every tiled fixture node's quad", () => {
    const nodes = editorFixture.frames.flatMap((frame) => frame.nodes);
    const tiled = nodes.filter((w) => w[NodeWord.flags] & tiles);
    expect(tiled.length).toBeGreaterThan(0);
    for (const w of tiled) {
      const node = nodeView(w);
      const [fw, fh] = node.wholeSource ? [16, 16] : [node.sourceWidth, node.sourceHeight];
      const p = tiledNode(node, fw, fh, placement());
      const quad = [
        [0, 0],
        [p.width, 0],
        [0, p.height],
        [p.width, p.height],
      ].map(([x, y]) => apply(p, x, y));
      expectClose(quad, corners(node, fw, fh));
      // The frame repeats at its own size rather than stretching to the quad.
      if (node.has(DrawFlags.TILE_X)) expect(p.tileScaleX).toBe(node.tileStretch);
      if (node.has(DrawFlags.TILE_X)) expect(p.width / p.tileScaleX).toBeGreaterThan(fw);
    }
  });

  it("repeats the frame from the top left at the stretch", () => {
    const w = words({
      transform: [1, 0, 0, 1, 100, 50],
      size: [64, 48],
      anchor: [0.5, 0.5],
      tileStretch: [2],
      flags: [DrawFlags.TILE_X],
    });
    const p = tiledNode(nodeView(w), 16, 16, placement());
    expect(p).toMatchObject({ width: 64, height: 48, tileScaleX: 2, tileScaleY: 3 });
    // Two repeats of a 16-texel frame at twice its size span the quad's 64.
    expect(texel(w, 16, 16, 0, 0, 0, 0)).toEqual([68, 26]);
    expect(texel(w, 16, 16, 1, 0, 0, 0)).toEqual([100, 26]);
    // Along y it does not tile: the frame stretches over the whole height.
    expect(texel(w, 16, 16, 0, 0, 0, 16)).toEqual([68, 74]);
  });

  it("repeats a flipped frame from the far edge", () => {
    const w = words({
      transform: [1, 0, 0, 1, 0, 0],
      size: [40, 16],
      tileStretch: [1],
      flags: [tiles | DrawFlags.FLIP_X],
    });
    // Texel 0 of the first repeat is at the right edge, mirrored.
    expect(texel(w, 16, 16, 0, 0, 0, 0)).toEqual([40, 0]);
    expect(texel(w, 16, 16, 0, 0, 1, 0)).toEqual([39, 0]);
    expect(texel(w, 16, 16, 1, 0, 0, 0)).toEqual([24, 0]);
  });
});

describe("prescaledTarget", () => {
  it("covers the canvas with world texels on whole target pixels", () => {
    // 919×600 at 1.53 device pixels per world unit, prescaled at 2.
    const t = prescaledTarget(919, 600, [455, 297], 1.53, 2);
    expect(t.ratio).toBeCloseTo(2 / 1.53, 12);
    expect(t.origin.every(Number.isInteger)).toBe(true);
    // It starts within a target pixel of the canvas and reaches past it.
    for (const axis of [0, 1]) {
      expect(t.offset[axis]).toBeLessThanOrEqual(0);
      expect(t.offset[axis] * t.ratio).toBeGreaterThan(-1);
    }
    expect((919 - t.offset[0]) * t.ratio).toBeLessThanOrEqual(t.width);
    expect((600 - t.offset[1]) * t.ratio).toBeLessThanOrEqual(t.height);
    // World (16, 32), 2 device pixels per unit in the target, is where the
    // view puts it on the canvas.
    const x = (t.origin[0] + 16 * 2) / t.ratio + t.offset[0];
    const y = (t.origin[1] + 32 * 2) / t.ratio + t.offset[1];
    expect(x).toBeCloseTo(455 + 16 * 1.53, 9);
    expect(y).toBeCloseTo(297 + 32 * 1.53, 9);
  });

  it("works out what the Rust side does", () => {
    // `a_prescaled_target_covers_the_canvas_with_texels_on_its_pixels` in
    // crates/awbrn-client/src/core/view.rs: a canvas origin of (455, 297).
    expect(prescaledTarget(919, 600, [455, 297], 1.53, 2)).toMatchObject({
      width: 1202,
      height: 786,
      origin: [595, 389],
    });
  });
});
