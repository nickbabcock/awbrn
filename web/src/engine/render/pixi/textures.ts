/**
 * The draw list's textures as Pixi holds them: one source per texture id, and
 * one texture per part of it that a node draws.
 */
import { BufferImageSource, Rectangle, Texture } from "pixi.js";
import { premultiplyLinear } from "../draw_list/color.ts";
import type { TextureFilter, TextureKey } from "../draw_list/protocol.ts";
import type { SheetPixels } from "./sheet_loader.ts";

interface Entry {
  source: BufferImageSource;
  /** Whether the source is this id's alone, to destroy with it, or a shared sheet. */
  owned: boolean;
  whole: Texture;
  /** Parts of the source by `frameKey`, or by a string for rects it cannot pack. */
  frames: Map<number | string, Texture>;
}

/** A source the GPU samples in linear light with premultiplied alpha, as Bevy blends. */
function linearSource(
  width: number,
  height: number,
  filter: TextureFilter,
  premultiplied: Uint8Array,
  label: string,
): BufferImageSource {
  return new BufferImageSource({
    resource: premultiplied,
    width,
    height,
    format: "rgba8unorm-srgb",
    alphaMode: "premultiplied-alpha",
    scaleMode: filter,
    autoGenerateMipmaps: false,
    // The sheets are uploaded once and drawn for as long as the board is up.
    // Pixi's collector would drop one off the GPU while it is out of sight,
    // only to upload all of it again when it comes back.
    autoGarbageCollect: false,
    label,
  });
}

/**
 * A rect's key when its corner and size are whole texels below 4096: four
 * 12-bit fields, exact as a double. Undefined for any other rect.
 */
export function frameKey(x: number, y: number, width: number, height: number): number | undefined {
  const fits = (v: number) => Number.isInteger(v) && v >= 0 && v < 4096;
  if (!fits(x) || !fits(y) || !fits(width) || !fits(height)) return undefined;
  return ((x * 4096 + y) * 4096 + width) * 4096 + height;
}

export class TextureRegistry {
  readonly #entries = new Map<number, Entry>();
  /** The sheets' sources by key and filter, kept across resets. */
  readonly #sheetSources = new Map<string, BufferImageSource>();
  #revision = 0;

  constructor(private readonly sheets: ReadonlyMap<TextureKey, SheetPixels>) {}

  /**
   * Bumped whenever a texture that nodes may hold goes away or is rebuilt, so
   * a backend knows to look its nodes' textures up again.
   */
  get revision(): number {
    return this.#revision;
  }

  /**
   * Registers a sheet under `id`. False when the sheet failed to load, which
   * leaves `id` unregistered: the nodes that draw it draw nothing.
   */
  registerKey(id: number, key: TextureKey, filter: TextureFilter): boolean {
    this.remove(id);
    const source = this.#sheetSource(key, filter);
    if (!source) return false;
    this.#entries.set(id, {
      source,
      owned: false,
      whole: new Texture({ source }),
      frames: new Map(),
    });
    return true;
  }

  /**
   * Registers pixels made in memory under `id`, or replaces those it holds.
   * `rgba8` is straight-alpha sRGB; it is premultiplied in place and kept as
   * the texture's own copy, so the caller must not reuse it.
   */
  registerPixels(
    id: number,
    width: number,
    height: number,
    filter: TextureFilter,
    rgba8: Uint8Array,
  ): void {
    const premultiplied = premultiplyLinear(rgba8, rgba8);
    const held = this.#entries.get(id);
    if (held?.owned && held.source.width === width && held.source.height === height) {
      // The textures cut from it stay valid; only the texels change.
      held.source.resource = premultiplied;
      held.source.scaleMode = filter;
      held.source.update();
      return;
    }
    this.remove(id);
    const source = linearSource(width, height, filter, premultiplied, `draw list ${id}`);
    this.#entries.set(id, {
      source,
      owned: true,
      whole: new Texture({ source }),
      frames: new Map(),
    });
  }

  /** Forgets texture `id`, destroying every texture cut from it. */
  remove(id: number): void {
    const entry = this.#entries.get(id);
    if (!entry) return;
    this.#entries.delete(id);
    this.#revision++;
    for (const texture of entry.frames.values()) texture.destroy(false);
    entry.whole.destroy(entry.owned);
  }

  /** Forgets every texture id. The sheets stay decoded and uploaded. */
  reset(): void {
    for (const id of Array.from(this.#entries.keys())) this.remove(id);
  }

  /**
   * The part of texture `id` at `x, y` of `width` by `height` texels, or the
   * whole of it when all four are zero. Undefined while `id` is unregistered.
   */
  get(id: number, x: number, y: number, width: number, height: number): Texture | undefined {
    const entry = this.#entries.get(id);
    if (!entry) return undefined;
    if (x === 0 && y === 0 && width === 0 && height === 0) return entry.whole;
    const key = frameKey(x, y, width, height) ?? `${x},${y},${width},${height}`;
    let texture = entry.frames.get(key);
    if (!texture) {
      texture = new Texture({ source: entry.source, frame: new Rectangle(x, y, width, height) });
      entry.frames.set(key, texture);
    }
    return texture;
  }

  /** How many textures are cut from `id`, for tests. */
  frameCount(id: number): number {
    return this.#entries.get(id)?.frames.size ?? 0;
  }

  destroy(): void {
    this.reset();
    for (const source of this.#sheetSources.values()) source.destroy();
    this.#sheetSources.clear();
  }

  #sheetSource(key: TextureKey, filter: TextureFilter): BufferImageSource | undefined {
    const cacheKey = `${key}|${filter}`;
    const held = this.#sheetSources.get(cacheKey);
    if (held) return held;
    const sheet = this.sheets.get(key);
    if (!sheet) return undefined;
    // Sources of one sheet under two filters share its texels.
    const source = linearSource(sheet.width, sheet.height, filter, sheet.premultiplied, key);
    this.#sheetSources.set(cacheKey, source);
    return source;
  }
}
