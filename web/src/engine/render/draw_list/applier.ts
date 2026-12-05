/** Applies drained draw list frames to a renderer behind `DrawBackend`. */
import { NodeWord, viewDrawFrame, WHITE_TEXTURE } from "./protocol.ts";
import type {
  DrawGlobals,
  DrawListFrame,
  DrawView,
  NodeView,
  TextureFilter,
  TextureKey,
} from "./protocol.ts";

/**
 * A renderer that keeps the draw list's nodes and textures. Calls come in a
 * frame's order: its changes, then an upsert per changed node, then
 * `endFrame`.
 */
export interface DrawBackend {
  /** Drops every node and texture: what follows is the whole scene. */
  reset(): void;
  /** A texture sheet, whose pixels the backend loads itself. */
  registerTextureKey(id: number, key: TextureKey, filter: TextureFilter): void;
  /**
   * A texture made in memory, or remade under the same id: straight-alpha
   * sRGB RGBA8 rows, top first.
   */
  registerTexturePixels(
    id: number,
    width: number,
    height: number,
    filter: TextureFilter,
    rgba8: Uint8Array,
  ): void;
  /** The texture is gone; the nodes that drew it are upserted this frame. */
  removeTexture(id: number): void;
  /** The node is gone. A later upsert may bring its id back as a new node. */
  removeNode(id: number): void;
  /**
   * Creates or updates node `id`. `node` is a cursor into wasm memory that
   * moves on after the call: copy what is kept.
   */
  upsertNode(id: number, node: NodeView): void;
  /** Where the board sits on the canvas. */
  setView(view: DrawView): void;
  setGlobals(globals: DrawGlobals): void;
  /** The frame is applied. */
  endFrame(): void;
}

/** What holds the nodes: the wasm `Memory`, whose buffer growth replaces. */
export interface DrawMemory {
  readonly buffer: ArrayBufferLike;
}

/**
 * Applies `frame` to `backend`, reading its nodes through `memory`, the wasm
 * memory. Its buffer is read only once the changes are applied, so neither
 * growth before the call nor a backend calling into wasm for a change leaves
 * the nodes on a detached buffer. Call it right after the drain: the nodes
 * hold only until the next call into the app.
 *
 * True when the frame held anything new: a change, or a node to upsert.
 */
export function applyDrawFrame(
  frame: DrawListFrame,
  memory: DrawMemory,
  backend: DrawBackend,
): boolean {
  for (const change of frame.changes) {
    switch (change.type) {
      case "reset":
        backend.reset();
        break;
      case "textureKey":
        backend.registerTextureKey(change.id, change.key, change.filter);
        break;
      case "texturePixels":
        backend.registerTexturePixels(
          change.id,
          change.width,
          change.height,
          change.filter,
          change.rgba8,
        );
        break;
      case "textureRemove":
        backend.removeTexture(change.id);
        break;
      case "remove":
        backend.removeNode(change.id);
        break;
      case "view":
        backend.setView(change);
        break;
      case "globals":
        backend.setGlobals(change);
        break;
      default:
        change satisfies never;
    }
  }
  const { changed, node } = viewDrawFrame(frame, memory.buffer);
  for (const id of changed) {
    backend.upsertNode(id, node.at(id));
  }
  backend.endFrame();
  return frame.changes.length > 0 || changed.length > 0;
}

export type ModelTexture =
  | { key: TextureKey; filter: TextureFilter }
  | { width: number; height: number; filter: TextureFilter; hash: string };

/**
 * A backend that knows only what the draw list told it and checks the
 * protocol as it goes, as the Rust tests' model does: for tests, and for
 * looking at what a renderer was sent.
 */
export class ModelBackend implements DrawBackend {
  readonly nodes = new Map<number, Uint32Array>();
  readonly textures = new Map<number, ModelTexture>();
  view: DrawView | undefined;
  globals: DrawGlobals | undefined;

  reset(): void {
    this.nodes.clear();
    this.textures.clear();
    this.view = undefined;
    this.globals = undefined;
  }

  registerTextureKey(id: number, key: TextureKey, filter: TextureFilter): void {
    if (this.textures.has(id)) {
      throw new Error(`Texture ${id} registered twice`);
    }
    this.textures.set(id, { key, filter });
  }

  registerTexturePixels(
    id: number,
    width: number,
    height: number,
    filter: TextureFilter,
    rgba8: Uint8Array,
  ): void {
    if (rgba8.length !== width * height * 4) {
      throw new Error(`Texture ${id}: ${rgba8.length} bytes for ${width}×${height}`);
    }
    this.textures.set(id, { width, height, filter, hash: fnv1a(rgba8) });
  }

  removeTexture(id: number): void {
    if (!this.textures.delete(id)) {
      throw new Error(`Texture ${id} removed but never sent`);
    }
  }

  removeNode(id: number): void {
    if (!this.nodes.delete(id)) {
      throw new Error(`Node ${id} removed but never sent`);
    }
  }

  upsertNode(id: number, node: NodeView): void {
    this.nodes.set(id, node.words());
  }

  setView({ origin, scale, prescaled }: DrawView): void {
    this.view = { origin: [origin[0], origin[1]], scale };
    if (prescaled) this.view.prescaled = structuredClone(prescaled);
  }

  setGlobals({ clearColor }: DrawGlobals): void {
    const [r, g, b, a] = clearColor;
    this.globals = { clearColor: [r, g, b, a] };
  }

  endFrame(): void {
    for (const [id, words] of this.nodes) {
      const texture = words[NodeWord.texture];
      if (texture !== WHITE_TEXTURE && !this.textures.has(texture)) {
        throw new Error(`Node ${id} draws texture ${texture}, never sent`);
      }
    }
  }
}

/** 64-bit FNV-1a, as hex: the Rust model's texture hash. */
function fnv1a(bytes: Uint8Array): string {
  let hash = 0xcbf29ce484222325n;
  for (const byte of bytes) {
    hash = BigInt.asUintN(64, (hash ^ BigInt(byte)) * 0x100000001b3n);
  }
  return hash.toString(16).padStart(16, "0");
}
