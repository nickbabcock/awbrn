import { describe, expect, it, vi } from "vitest";
import type { Renderer } from "pixi.js";
import { Ticker, TilingSprite } from "pixi.js";
import { nodeView } from "../../../../test/draw_list_fixture.ts";
import { prescaledTarget } from "../draw_list/geometry.ts";
import { DrawFlags, NODE_STRIDE, NodeWord } from "../draw_list/protocol.ts";
import { PixiBackend } from "./backend.ts";

// The encode pass compiles a WebGL program, which needs a browser; the
// stand-in draws the scene with one render call, and shows it again with
// one of no container.
const sharp = vi.hoisted(() => ({ placements: [] as unknown[] }));
vi.mock("./presenter.ts", () => ({
  LinearPresenter: class {
    constructor(private readonly renderer: Renderer) {}
    setClearColor() {}
    setSharp(placement: unknown) {
      sharp.placements.push(placement);
    }
    resize() {}
    present(container: unknown) {
      this.renderer.render({ container } as never);
    }
    show() {
      this.renderer.render({} as never);
    }
    destroy() {}
  },
}));

const { VISIBLE, OPAQUE, TILE_X, FLIP_X } = DrawFlags;

function words(fields: Partial<Record<keyof typeof NodeWord, number[]>>): Uint32Array {
  const f32 = new Float32Array(NODE_STRIDE);
  const u32 = new Uint32Array(f32.buffer);
  f32.set([1, 0, 0, 1, 0, 0], NodeWord.transform);
  f32.set([1, 1, 1, 1], NodeWord.tint);
  f32[NodeWord.tileStretch] = 1;
  for (const [name, values] of Object.entries(fields)) {
    const at = NodeWord[name as keyof typeof NodeWord];
    if (name === "texture" || name === "flags") u32.set(values, at);
    else f32.set(values, at);
  }
  return u32;
}

function backend(maxTextureSize?: number) {
  const MAX_TEXTURE_SIZE = 0x0d33;
  const gl = maxTextureSize && {
    MAX_TEXTURE_SIZE,
    getParameter: (name: number) => (name === MAX_TEXTURE_SIZE ? maxTextureSize : undefined),
  };
  const renderer = {
    width: 64,
    height: 32,
    gl,
    render: vi.fn(),
    resize: vi.fn(function (this: { width: number; height: number }, w: number, h: number) {
      this.width = w;
      this.height = h;
    }),
  } as unknown as Renderer;
  const canvas = new EventTarget() as OffscreenCanvas;
  const pixi = new PixiBackend(renderer, {
    canvas,
    width: 64,
    height: 32,
    sheets: new Map(),
  });
  pixi.registerTexturePixels(1, 32, 16, "nearest", new Uint8Array(32 * 16 * 4));
  return { pixi, renderer, canvas };
}

const node = (fields: Partial<Record<keyof typeof NodeWord, number[]>>) => nodeView(words(fields));

describe("PixiBackend", () => {
  it("draws opaque nodes first, then by z with ties by node id", () => {
    const { pixi } = backend();
    pixi.upsertNode(5, node({ z: [2], texture: [1], flags: [VISIBLE] }));
    pixi.upsertNode(3, node({ z: [2], texture: [1], flags: [VISIBLE] }));
    pixi.upsertNode(4, node({ z: [1], texture: [1], flags: [VISIBLE] }));
    pixi.upsertNode(9, node({ z: [9], texture: [1], flags: [VISIBLE | OPAQUE] }));
    pixi.upsertNode(8, node({ z: [0], texture: [1], flags: [VISIBLE | OPAQUE] }));
    pixi.endFrame();
    expect(pixi.drawOrder.map(({ id, opaque }) => [id, opaque])).toEqual([
      [8, true],
      [9, true],
      [4, false],
      [3, false],
      [5, false],
    ]);

    // A node moves between layers and along z.
    pixi.upsertNode(9, node({ z: [1.5], texture: [1], flags: [VISIBLE] }));
    pixi.upsertNode(5, node({ z: [0], texture: [1], flags: [VISIBLE] }));
    pixi.removeNode(3);
    pixi.endFrame();
    expect(pixi.drawOrder.map(({ id }) => id)).toEqual([8, 5, 4, 9]);
  });

  it("places a sprite by its frame and a tiling node by its size", () => {
    const { pixi } = backend();
    pixi.upsertNode(
      0,
      node({
        transform: [1, 0, 0, 1, 10, 20],
        size: [32, 32],
        anchor: [0.5, 0.5],
        source: [0, 0, 16, 16],
        texture: [1],
        flags: [VISIBLE | FLIP_X],
      }),
    );
    pixi.upsertNode(
      1,
      node({
        size: [64, 48],
        source: [16, 0, 16, 16],
        tileStretch: [2],
        texture: [1],
        flags: [VISIBLE | TILE_X | OPAQUE],
      }),
    );
    pixi.endFrame();
    const sprite = pixi.nodeView(0)!;
    expect(sprite).not.toBeInstanceOf(TilingSprite);
    expect(sprite.texture.frame).toMatchObject({ x: 0, y: 0, width: 16, height: 16 });
    // Mirrored: texel 0 at the right edge, the frame doubled to 32.
    expect(sprite.position).toMatchObject({ x: 26, y: 4 });
    expect(Math.abs(sprite.scale.x)).toBeCloseTo(2);
    expect(sprite.scale.y).toBeCloseTo(2);
    expect(sprite.blendMode).toBe("normal");

    const tiling = pixi.nodeView(1) as TilingSprite;
    expect(tiling).toBeInstanceOf(TilingSprite);
    expect([tiling.width, tiling.height]).toEqual([64, 48]);
    expect([tiling.tileScale.x, tiling.tileScale.y]).toEqual([2, 3]);
    expect([tiling.scale.x, tiling.scale.y]).toEqual([1, 1]);
    expect(tiling.blendMode).toBe("none");

    // The same id drawn without tiling becomes a sprite again.
    pixi.upsertNode(1, node({ texture: [1], flags: [VISIBLE] }));
    pixi.endFrame();
    expect(pixi.nodeView(1)).not.toBeInstanceOf(TilingSprite);
    expect(pixi.drawOrder.map(({ id, tiled }) => [id, tiled])).toEqual([
      [0, false],
      [1, false],
    ]);
  });

  it("tints in linear light", () => {
    const { pixi } = backend();
    pixi.upsertNode(0, node({ tint: [0.5, 1, 0, 0.25], texture: [1], flags: [VISIBLE] }));
    const view = pixi.nodeView(0)!;
    // sRGB 0.5 is 0.214 in linear light: byte 55.
    expect(view.tint).toBe(0x37ff00);
    expect(view.alpha).toBe(0.25);
  });

  it("draws an opaque node at full alpha, as Bevy does", () => {
    const { pixi } = backend();
    pixi.upsertNode(0, node({ tint: [1, 1, 1, 0.5], texture: [1], flags: [VISIBLE | OPAQUE] }));
    pixi.upsertNode(1, node({ tint: [1, 1, 1, 0.5], texture: [1], flags: [VISIBLE] }));
    expect(pixi.nodeView(0)!.alpha).toBe(1);
    expect(pixi.nodeView(1)!.alpha).toBe(0.5);
  });

  it("warns once when an opaque node lies above a transparent one", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const { pixi } = backend();
      pixi.upsertNode(0, node({ z: [0], texture: [1], flags: [VISIBLE | OPAQUE] }));
      pixi.upsertNode(1, node({ z: [1], texture: [1], flags: [VISIBLE] }));
      pixi.endFrame();
      expect(warn).not.toHaveBeenCalled();
      pixi.upsertNode(0, node({ z: [2], texture: [1], flags: [VISIBLE | OPAQUE] }));
      pixi.endFrame();
      pixi.upsertNode(0, node({ z: [3], texture: [1], flags: [VISIBLE | OPAQUE] }));
      pixi.endFrame();
      expect(warn).toHaveBeenCalledTimes(1);
    } finally {
      warn.mockRestore();
    }
  });

  it("leaves hidden nodes and cleared ones out of the occlusion check", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const { pixi } = backend();
      pixi.upsertNode(0, node({ z: [5], texture: [1], flags: [OPAQUE] }));
      pixi.upsertNode(1, node({ z: [1], texture: [1], flags: [VISIBLE] }));
      pixi.endFrame();
      pixi.upsertNode(0, node({ z: [5], texture: [1], flags: [VISIBLE | OPAQUE] }));
      pixi.upsertNode(0, node({ z: [5], texture: [1], flags: [OPAQUE] }));
      pixi.endFrame();
      expect(warn).not.toHaveBeenCalled();

      // The backdrop's range must not outlive a reset that leaves no opaque node.
      pixi.upsertNode(0, node({ z: [0], texture: [1], flags: [VISIBLE | OPAQUE] }));
      pixi.upsertNode(1, node({ z: [9], texture: [1], flags: [VISIBLE] }));
      pixi.endFrame();
      pixi.upsertNode(0, node({ z: [5], texture: [1], flags: [VISIBLE | OPAQUE] }));
      pixi.upsertNode(1, node({ z: [5], texture: [1], flags: [VISIBLE] }));
      pixi.endFrame();
      pixi.reset();
      pixi.registerTexturePixels(1, 32, 16, "nearest", new Uint8Array(32 * 16 * 4));
      pixi.upsertNode(0, node({ z: [1], texture: [1], flags: [VISIBLE] }));
      pixi.endFrame();
      expect(warn).not.toHaveBeenCalled();

      pixi.upsertNode(1, node({ z: [3], texture: [1], flags: [VISIBLE | OPAQUE] }));
      pixi.endFrame();
      expect(warn).toHaveBeenCalledTimes(1);
    } finally {
      warn.mockRestore();
    }
  });

  it("draws again when the context comes back", () => {
    const { pixi, renderer, canvas } = backend();
    pixi.render(0);
    canvas.dispatchEvent(new Event("webglcontextrestored"));
    pixi.render(5000);
    expect(renderer.render).toHaveBeenCalledTimes(2);
    expect(vi.mocked(renderer.render).mock.calls[1][0]).toHaveProperty("container");
  });

  it("hides a node that is not visible or draws a texture it lacks", () => {
    const { pixi } = backend();
    pixi.upsertNode(0, node({ texture: [1], flags: [VISIBLE] }));
    pixi.upsertNode(0, node({ texture: [1], flags: [0] }));
    expect(pixi.nodeView(0)!.visible).toBe(false);
    pixi.upsertNode(0, node({ texture: [7], flags: [VISIBLE] }));
    expect(pixi.nodeView(0)!.visible).toBe(false);
    pixi.upsertNode(1, node({ texture: [7], flags: [VISIBLE] }));
    expect(pixi.nodeView(1)).toBeUndefined();
  });

  it("looks textures up again when pixels come back at a new size", () => {
    const { pixi } = backend();
    pixi.upsertNode(0, node({ source: [0, 0, 8, 8], texture: [1], flags: [VISIBLE] }));
    pixi.endFrame();
    const before = pixi.nodeView(0)!.texture;
    pixi.registerTexturePixels(1, 16, 16, "nearest", new Uint8Array(16 * 16 * 4));
    pixi.endFrame();
    const after = pixi.nodeView(0)!.texture;
    expect(before.destroyed).toBe(true);
    expect(after.destroyed).toBe(false);
    expect(after.frame).toMatchObject({ width: 8, height: 8 });
    expect(after.source.width).toBe(16);

    pixi.removeTexture(1);
    pixi.endFrame();
    expect(pixi.nodeView(0)!.visible).toBe(false);
  });

  it("draws only frames with something new, and shows the last a while after", () => {
    const { pixi, renderer } = backend();
    const render = vi.mocked(renderer.render);
    const drawn = () => render.mock.calls.filter(([options]) => "container" in options).length;
    const shown = () => render.mock.calls.length - drawn();
    pixi.render(0);
    pixi.render(16);
    expect([drawn(), shown()]).toEqual([1, 1]);
    pixi.setView({ origin: [3, 4], scale: 2, scaleFactor: 1.5, prescale: 0 });
    pixi.render(33);
    pixi.resize(64, 32);
    pixi.render(50);
    expect([drawn(), shown()]).toEqual([2, 2]);
    // Still since 33: shown until a second has passed, then left alone.
    pixi.render(1032);
    pixi.render(1033);
    pixi.render(5000);
    expect([drawn(), shown()]).toEqual([2, 3]);
    pixi.resize(128, 32);
    expect(renderer.resize).toHaveBeenCalledWith(128, 32, 1);
    pixi.render(5016);
    expect([drawn(), shown()]).toEqual([3, 3]);
  });

  it("draws a prescaled board into a target of its own, until it is drawn straight", () => {
    const { pixi } = backend();
    const world = () => pixi.nodeView(0)!.parent!.parent!;
    pixi.upsertNode(0, node({ texture: [1], flags: [VISIBLE] }));
    sharp.placements.length = 0;
    // 1.53 device pixels per world unit, a target pixel a texel, on the
    // 64×32 canvas.
    pixi.setView({ origin: [20, 10], scale: 1.53, scaleFactor: 1, prescale: 1 });
    const target = prescaledTarget(64, 32, [20, 10], 1.53, 1);
    expect(sharp.placements).toEqual([target]);
    expect([world().position.x, world().position.y]).toEqual(target.origin);
    expect(world().scale.x).toBe(1);
    // A new canvas size places it again.
    pixi.resize(128, 32);
    expect(sharp.placements.at(-1)).toEqual(prescaledTarget(128, 32, [20, 10], 1.53, 1));
    pixi.setView({ origin: [20, 10], scale: 2, scaleFactor: 1, prescale: 0 });
    expect(sharp.placements.at(-1)).toBeNull();
    expect([world().position.x, world().position.y, world().scale.x]).toEqual([20, 10, 2]);
  });

  it("draws a board straight whose target would be past the renderer's largest texture", () => {
    const world = (pixi: PixiBackend) => pixi.nodeView(0)!.parent!.parent!;
    for (const [max, drawn] of [
      [128, true],
      [96, false],
    ] as const) {
      const { pixi } = backend(max);
      pixi.upsertNode(0, node({ texture: [1], flags: [VISIBLE] }));
      sharp.placements.length = 0;
      // 0.6 device pixels per world unit: a target 107 pixels across.
      pixi.setView({ origin: [20, 10], scale: 0.6, scaleFactor: 1, prescale: 1 });
      const target = prescaledTarget(64, 32, [20, 10], 0.6, 1);
      expect(target.width).toBe(108);
      expect(sharp.placements).toEqual([drawn ? target : null]);
      expect(world(pixi).scale.x).toBe(drawn ? 1 : 0.6);
    }
  });

  it("runs Pixi's scheduled tasks on its own frames", () => {
    const { pixi } = backend();
    const update = vi.spyOn(Ticker.system, "update").mockImplementation(() => {});
    try {
      pixi.render(16);
      pixi.render(5000);
      expect(update.mock.calls).toEqual([[16], [5000]]);
    } finally {
      update.mockRestore();
    }
  });

  it("draws a flat color from the palette, untinted, and a tiled one tinted", () => {
    const { pixi } = backend();
    const dark = { tint: [0.05, 0.06, 0.08, 0.6], size: [16, 1], flags: [VISIBLE] };
    pixi.upsertNode(0, node({ ...dark, texture: [0] }));
    pixi.upsertNode(1, node({ ...dark, texture: [0] }));
    pixi.endFrame();
    const view = pixi.nodeView(0)!;
    expect(view.texture).toBe(pixi.nodeView(1)!.texture);
    expect(view.texture.label).toBe("color #0d0f14");
    expect(view.texture.source.format).toBe("rgba8unorm-srgb");
    expect(view.tint).toBe(0xffffff);
    expect(view.alpha).toBeCloseTo(0.6);
    // Drawn at its size from the one texel.
    expect(view.width).toBeCloseTo(16);

    pixi.upsertNode(0, node({ ...dark, texture: [0], flags: [VISIBLE | TILE_X] }));
    const tiled = pixi.nodeView(0)!;
    expect(tiled).toBeInstanceOf(TilingSprite);
    expect(tiled.texture.label).not.toBe("color #0d0f14");
    expect(tiled.tint).not.toBe(0xffffff);
  });
});
