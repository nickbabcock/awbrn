/**
 * Draws the draw list with Pixi over WebGL2: a sprite per node, in a world
 * the board's view places on the canvas, shown in linear light.
 */
import {
  Container,
  DOMAdapter,
  GlProgram,
  Matrix,
  Sprite,
  Texture,
  Ticker,
  TilingSprite,
  WebGLRenderer,
  WebWorkerAdapter,
} from "pixi.js";
import type { DrawBackend } from "../draw_list/applier.ts";
import { linearTint } from "../draw_list/color.ts";
import { nodeMatrix, tiledNode } from "../draw_list/geometry.ts";
import type { TiledPlacement } from "../draw_list/geometry.ts";
import { DrawFlags, WHITE_TEXTURE } from "../draw_list/protocol.ts";
import type {
  DrawGlobals,
  DrawView,
  NodeView,
  TextureFilter,
  TextureKey,
} from "../draw_list/protocol.ts";
import { ColorPalette } from "./palette.ts";
import { LinearPresenter } from "./presenter.ts";
import type { SheetPixels } from "./sheet_loader.ts";
import { TextureRegistry } from "./textures.ts";

const TILES = DrawFlags.TILE_X | DrawFlags.TILE_Y;

/**
 * How long after the board last changed (ms) every frame is still shown,
 * the last scene again when nothing is new.
 *
 * The browser times animation frames off a clock it sets again from each
 * frame the display shows. Shown now and then, the canvas lets that clock
 * run free between frames and jump when the next one is shown, by a few
 * milliseconds, so frames come at uneven intervals, in the page and in this
 * worker alike. A board animates in steps several frames apart, so every
 * frame is shown while it does, which keeps that clock steady. Showing the
 * last scene again is one full-screen pass, not a redraw.
 *
 * Units and buildings animate in place, a frame every few hundred ms, so
 * with any on the board this window never closes and a frame is shown on
 * every animation frame, as Bevy shows one. It closes only on a board with
 * neither, such as a blank editor's; a paused or hidden game shows nothing
 * either way.
 */
const SHOW_AFTER_CHANGE = 1000;

/**
 * The same on a still board, where nothing loops: long enough for a unit's
 * walk or the camera's move, and short enough that the swap of a unit's
 * status marks, once a second, leaves the GPU idle in between.
 */
const SHOW_AFTER_CHANGE_STILL = 100;

/** A node as Pixi draws it. */
interface NodeEntry {
  readonly id: number;
  view: Sprite | TilingSprite;
  layer: Layer;
  z: number;
  /** The texture id it draws, and the part of it, to look up again if it is remade. */
  texture: number;
  source: [x: number, y: number, width: number, height: number];
  /** The tint last set, so an unchanged one is not converted again. */
  tint: [r: number, g: number, b: number];
  /** Whether its color comes from the palette, with the sprite left untinted. */
  paletted: boolean;
}

/**
 * Nodes drawn in the order of their z, ties broken by node id. Pixi sorts by
 * `zIndex` alone, so each node's is its rank, given anew whenever the order
 * may have changed.
 */
class Layer {
  readonly container: Container;
  readonly #entries = new Set<NodeEntry>();
  #dirty = false;
  /** The lowest and highest z among the visible nodes, as of the last sort. */
  minZ = Infinity;
  maxZ = -Infinity;

  constructor(
    label: string,
    readonly blendMode: "none" | "normal",
  ) {
    this.container = new Container({ label, sortableChildren: true });
  }

  add(entry: NodeEntry): void {
    entry.layer = this;
    entry.view.blendMode = this.blendMode;
    this.#entries.add(entry);
    this.container.addChild(entry.view);
    this.#dirty = true;
  }

  remove(entry: NodeEntry): void {
    this.#entries.delete(entry);
    this.container.removeChild(entry.view);
    this.#dirty = true;
  }

  reorder(): void {
    this.#dirty = true;
  }

  /** Shows or hides a node, and so whether its z counts in the range. */
  setVisible(entry: NodeEntry, visible: boolean): void {
    if (entry.view.visible === visible) return;
    entry.view.visible = visible;
    this.#dirty = true;
  }

  /** Ranks the nodes when they may have moved. True when it did. */
  sort(): boolean {
    if (!this.#dirty) return false;
    this.#dirty = false;
    const ranked = Array.from(this.#entries).sort((a, b) => a.z - b.z || a.id - b.id);
    for (let i = 0; i < ranked.length; i++) ranked[i].view.zIndex = i;
    const shown = ranked.filter((entry) => entry.view.visible);
    this.minZ = shown.length > 0 ? shown[0].z : Infinity;
    this.maxZ = shown.length > 0 ? shown[shown.length - 1].z : -Infinity;
    return true;
  }

  clear(): void {
    for (const entry of this.#entries) entry.view.destroy();
    this.#entries.clear();
    this.#dirty = false;
    this.minZ = Infinity;
    this.maxZ = -Infinity;
  }
}

export interface PixiBackendOptions {
  canvas: OffscreenCanvas;
  /** The canvas's size in device pixels. */
  width: number;
  height: number;
  /** Every sheet that loaded, by the key the draw list names it with. */
  sheets: ReadonlyMap<TextureKey, SheetPixels>;
  /** Keeps the last frame readable after it is shown, for comparing frames. */
  preserveDrawingBuffer?: boolean;
}

/** What a backend is made with, given the renderer `create` made. */
export interface PixiBackendSetup extends Omit<PixiBackendOptions, "preserveDrawingBuffer"> {
  /** The widest texture the renderer takes, which bounds a prescaled target. */
  maxTextureSize: number;
}

export class PixiBackend implements DrawBackend {
  readonly #textures: TextureRegistry;
  /** The colors of the nodes that draw the white texture. */
  readonly #palette = new ColorPalette();
  readonly #presenter: LinearPresenter;
  /** What is drawn into the presenter's target. */
  readonly #root = new Container({ label: "root" });
  /** Placed by the view; holds the layers. */
  readonly #world = new Container({ label: "world", isRenderGroup: true });
  /**
   * Opaque nodes overwrite what is under them, at full alpha, and go first.
   * Bevy draws them first too, but writes depth, so they hide any node of
   * lower z drawn after them; Pixi has no depth here, so this assumes no
   * transparent node lies below an opaque one, and warns once when one
   * does. It also assumes their texels are opaque: Bevy draws a partly
   * transparent texel's straight color at full alpha, and Pixi its color
   * times its alpha. Today only the board's frame and the map's backdrop
   * over it are opaque, below everything: the frame a flat color, the
   * backdrop in fully opaque tiles.
   */
  readonly #opaque = new Layer("opaque", "none");
  readonly #transparent = new Layer("transparent", "normal");
  readonly #nodes: (NodeEntry | undefined)[] = [];
  readonly #matrix = new Matrix();
  readonly #placement: TiledPlacement = {
    a: 1,
    b: 0,
    c: 0,
    d: 1,
    tx: 0,
    ty: 0,
    width: 0,
    height: 0,
    tileScaleX: 1,
    tileScaleY: 1,
  };
  #view: DrawView | undefined;
  /** Whether anything changed since the last frame was shown. */
  #dirty = true;
  /** When the scene was last drawn, on the clock `render` is given. */
  #drawnAt = -Infinity;
  #showAfterChange = SHOW_AFTER_CHANGE;
  #textureRevision = 0;
  #warnedOcclusion = false;
  readonly #canvas: OffscreenCanvas;
  /** The widest texture the renderer's WebGL2 takes, which bounds a prescaled target. */
  readonly #maxTextureSize: number;

  /**
   * A backend drawing with `renderer` to `options.canvas`, the renderer's
   * own: `create` makes both, and tests pass stand-ins.
   */
  constructor(
    readonly renderer: WebGLRenderer,
    options: PixiBackendSetup,
  ) {
    this.#textures = new TextureRegistry(options.sheets);
    this.#presenter = new LinearPresenter(renderer, options.width, options.height);
    this.#maxTextureSize = options.maxTextureSize;
    this.#world.addChild(this.#opaque.container, this.#transparent.container);
    this.#root.addChild(this.#world);
    // Pixi restores its own context and uploads its textures again; the
    // frame is drawn again once it has.
    this.#canvas = options.canvas;
    this.#canvas.addEventListener("webglcontextrestored", this.#onRestored);
  }

  /**
   * A backend drawing to `canvas` with WebGL2, which Pixi then holds.
   * Rejects where WebGL2 is missing: the presenter needs its sRGB targets
   * and GLSL ES 3.0. The WebGL renderer is made directly rather than
   * detected, so the worker carries neither Pixi's WebGPU renderer nor its
   * canvas one.
   */
  static async create(options: PixiBackendOptions): Promise<PixiBackend> {
    DOMAdapter.set(WebWorkerAdapter);
    // Pixi's system ticker runs the renderer's scheduled tasks, its texture
    // collection among them, and would ask for animation frames of its own
    // once the renderer adds them. `render` drives it from the frame loop's.
    Ticker.system.autoStart = false;
    Ticker.system.stop();
    // A tiled sprite counts its repeats across the whole board, which a phone's
    // 16-bit floats are too coarse for.
    GlProgram.defaultOptions.preferredFragmentPrecision = "highp";
    const renderer = new WebGLRenderer();
    await renderer.init({
      preferWebGLVersion: 2,
      canvas: options.canvas,
      width: options.width,
      height: options.height,
      resolution: 1,
      autoDensity: false,
      antialias: false,
      premultipliedAlpha: true,
      preserveDrawingBuffer: options.preserveDrawingBuffer ?? false,
      roundPixels: false,
      clearBeforeRender: true,
      background: 0x000000,
      backgroundAlpha: 1,
    });
    if (renderer.context.webGLVersion !== 2) {
      renderer.destroy();
      throw new Error(`Pixi needs WebGL2 to draw the board, and got WebGL1`);
    }
    const { gl } = renderer;
    const maxTextureSize = gl.getParameter(gl.MAX_TEXTURE_SIZE) as number;
    return new PixiBackend(renderer, { ...options, maxTextureSize });
  }

  reset(): void {
    this.#opaque.clear();
    this.#transparent.clear();
    this.#nodes.length = 0;
    this.#textures.reset();
    this.#dirty = true;
  }

  registerTextureKey(id: number, key: TextureKey, filter: TextureFilter): void {
    if (!this.#textures.registerKey(id, key, filter)) {
      console.warn(`Texture ${id} (${key}) has no pixels: its nodes draw nothing`);
    }
    this.#dirty = true;
  }

  registerTexturePixels(
    id: number,
    width: number,
    height: number,
    filter: TextureFilter,
    rgba8: Uint8Array,
  ): void {
    // The change was copied out of wasm for this call, so its bytes are ours.
    this.#textures.registerPixels(id, width, height, filter, rgba8);
    this.#dirty = true;
  }

  removeTexture(id: number): void {
    this.#textures.remove(id);
    this.#dirty = true;
  }

  removeNode(id: number): void {
    const entry = this.#nodes[id];
    if (!entry) return;
    this.#nodes[id] = undefined;
    entry.layer.remove(entry);
    entry.view.destroy();
    this.#dirty = true;
  }

  upsertNode(id: number, node: NodeView): void {
    this.#dirty = true;
    let entry = this.#nodes[id];
    const flags = node.flags;
    const tiled = (flags & TILES) !== 0;
    // A flat color is drawn from the palette rather than tinted, unless it
    // tiles: a tiling sprite repeats the whole of its texture's source.
    const color =
      node.texture === WHITE_TEXTURE && !tiled
        ? this.#palette.get(node.tintR, node.tintG, node.tintB, this.#colorsDrawn)
        : undefined;
    const texture =
      node.texture === WHITE_TEXTURE
        ? (color ?? Texture.WHITE)
        : this.#textures.get(
            node.texture,
            node.sourceX,
            node.sourceY,
            node.sourceWidth,
            node.sourceHeight,
          );
    if (!(flags & DrawFlags.VISIBLE) || !texture) {
      if (entry) entry.layer.setVisible(entry, false);
      return;
    }

    const layer = flags & DrawFlags.OPAQUE ? this.#opaque : this.#transparent;
    if (entry && entry.view instanceof TilingSprite !== tiled) {
      this.removeNode(id);
      entry = undefined;
    }
    if (!entry) {
      entry = {
        id,
        view: tiled ? new TilingSprite({ texture }) : new Sprite({ texture }),
        layer,
        z: node.z,
        texture: node.texture,
        source: [0, 0, 0, 0],
        tint: [-1, -1, -1],
        paletted: false,
      };
      this.#nodes[id] = entry;
      layer.add(entry);
    } else if (entry.layer !== layer) {
      entry.layer.remove(entry);
      entry.z = node.z;
      layer.add(entry);
    } else if (entry.z !== node.z) {
      entry.z = node.z;
      layer.reorder();
    }
    entry.texture = node.texture;
    entry.source[0] = node.sourceX;
    entry.source[1] = node.sourceY;
    entry.source[2] = node.sourceWidth;
    entry.source[3] = node.sourceHeight;

    const view = entry.view;
    view.texture = texture;
    layer.setVisible(entry, true);
    const { width: fw, height: fh } = texture.frame;
    const m = this.#matrix;
    if (view instanceof TilingSprite) {
      const p = tiledNode(node, fw, fh, this.#placement);
      m.set(p.a, p.b, p.c, p.d, p.tx, p.ty);
      view.setSize(p.width, p.height);
      view.tileScale.set(p.tileScaleX, p.tileScaleY);
    } else {
      nodeMatrix(node, fw, fh, m);
    }
    view.setFromMatrix(m);

    const paletted = color !== undefined;
    const [r, g, b] = entry.tint;
    if (paletted !== entry.paletted || r !== node.tintR || g !== node.tintG || b !== node.tintB) {
      entry.paletted = paletted;
      entry.tint[0] = node.tintR;
      entry.tint[1] = node.tintG;
      entry.tint[2] = node.tintB;
      view.tint = paletted ? 0xffffff : linearTint(node.tintR, node.tintG, node.tintB);
    }
    // Bevy draws an opaque node at full alpha, whatever its tint's.
    view.alpha = layer === this.#opaque ? 1 : node.tintA;
  }

  setView(view: DrawView): void {
    this.#view = view;
    this.#placeWorld();
    this.#dirty = true;
  }

  /** Places the board on the canvas, or in its prescaled target. */
  #placeWorld(): void {
    const view = this.#view;
    if (!view) return;
    // Device pixels, whole where the draw list promises them, so texels land
    // on pixels as they do in Bevy, which draws into the same target.
    const { origin, scale, prescaled } = view;
    // WebGL2 promises only 2048 pixels a side, where Bevy's WebGPU promises
    // 8192: a target past this renderer's own limit is drawn straight.
    if (prescaled && Math.max(prescaled.width, prescaled.height) <= this.#maxTextureSize) {
      this.#world.position.set(prescaled.origin[0], prescaled.origin[1]);
      this.#world.scale.set(prescaled.scale);
      this.#presenter.setSharp(prescaled);
    } else {
      this.#world.position.set(origin[0], origin[1]);
      this.#world.scale.set(scale);
      this.#presenter.setSharp(null);
    }
  }

  setGlobals({ clearColor }: DrawGlobals): void {
    this.#presenter.setClearColor(clearColor);
    this.#dirty = true;
  }

  endFrame(): void {
    this.#palette.flush();
    this.#refreshTextures();
    const moved = this.#opaque.sort();
    if ((this.#transparent.sort() || moved) && !this.#warnedOcclusion) {
      if (this.#opaque.maxZ > this.#transparent.minZ) {
        this.#warnedOcclusion = true;
        console.warn(
          `An opaque node at z ${this.#opaque.maxZ} is above a transparent one at z ` +
            `${this.#transparent.minZ}: Bevy hides the transparent one where they overlap, and Pixi does not`,
        );
      }
    }
  }

  /** Whether the board holds still while nothing happens on it. */
  setStill(still: boolean): void {
    this.#showAfterChange = still ? SHOW_AFTER_CHANGE_STILL : SHOW_AFTER_CHANGE;
  }

  /** The canvas's new size in device pixels. */
  resize(width: number, height: number): void {
    if (width === this.renderer.width && height === this.renderer.height) return;
    this.renderer.resize(width, height, 1);
    this.#presenter.resize(width, height);
    this.#placeWorld();
    this.#dirty = true;
  }

  /**
   * Shows what was applied, on a frame starting at `now` (ms), and runs
   * Pixi's scheduled tasks. A frame with nothing new is not drawn again: the
   * last scene is shown again within `#showAfterChange` of a change, and
   * after that the canvas keeps showing it.
   */
  render(now: number): void {
    Ticker.system.update(now);
    if (this.#dirty) {
      this.#dirty = false;
      this.#drawnAt = now;
      this.#presenter.present(this.#root);
    } else if (now - this.#drawnAt < this.#showAfterChange) {
      this.#presenter.show();
    }
  }

  destroy(): void {
    this.#canvas.removeEventListener("webglcontextrestored", this.#onRestored);
    this.reset();
    this.#root.destroy({ children: true });
    this.#presenter.destroy();
    this.#textures.destroy();
    this.#palette.destroy();
    this.renderer.destroy();
  }

  /** The nodes in draw order, opaque first, for tests and debugging. */
  get drawOrder(): { id: number; opaque: boolean; tiled: boolean; visible: boolean }[] {
    return [this.#opaque, this.#transparent].flatMap((layer) =>
      [...layer.container.children]
        .sort((a, b) => a.zIndex - b.zIndex)
        .map((view) => {
          const entry = this.#nodes.find((e) => e?.view === view)!;
          return {
            id: entry.id,
            opaque: layer === this.#opaque,
            tiled: view instanceof TilingSprite,
            visible: view.visible,
          };
        }),
    );
  }

  /** What draws node `id`, for tests and debugging. */
  nodeView(id: number): Sprite | TilingSprite | undefined {
    return this.#nodes[id]?.view;
  }

  /** The palette's colors the nodes draw, for a full palette to keep. */
  readonly #colorsDrawn = () =>
    this.#nodes.flatMap((entry) => (entry?.paletted ? [entry.view.texture] : []));

  readonly #onRestored = () => {
    this.#dirty = true;
  };

  /**
   * Looks the textures of every node up again after one went away or was
   * remade. The draw list upserts the nodes of a removed texture the same
   * frame, so this catches pixels sent again at a new size, which leave the
   * nodes cut from the old ones holding a destroyed texture. A node whose
   * texture is gone hides until it is upserted.
   */
  #refreshTextures(): void {
    const revision = this.#textures.revision;
    if (revision === this.#textureRevision) return;
    this.#textureRevision = revision;
    for (const entry of this.#nodes) {
      if (!entry || entry.texture === WHITE_TEXTURE) continue;
      const [x, y, width, height] = entry.source;
      const texture = this.#textures.get(entry.texture, x, y, width, height);
      entry.view.texture = texture ?? Texture.EMPTY;
      if (!texture) entry.layer.setVisible(entry, false);
    }
  }
}
