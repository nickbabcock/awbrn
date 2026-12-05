/**
 * Flat colors as texels, for the nodes that draw the 1×1 white texture
 * tinted.
 *
 * Pixi's batcher hands a sprite's tint to the GPU as 8 bits a channel, and
 * the backend's tints are in linear light, where 8 bits round dark colors
 * badly: sRGB 0.05 is linear 0.0039, one step of 255. Bevy multiplies a
 * float tint. A texel of an sRGB texture keeps its color in sRGB, so the
 * GPU decodes it to linear light about as finely as Bevy's float, and the
 * sprite is left untinted. Every color shares one source, so the sprites
 * that draw them batch together.
 */
import { BufferImageSource, Rectangle, Texture } from "pixi.js";

/** Each color fills a block this many texels a side and is cut from its middle texel. */
const BLOCK = 3;

export class ColorPalette {
  readonly source: BufferImageSource;
  readonly #texels: Uint8Array;
  readonly #textures = new Map<number, Texture>();
  readonly #columns: number;
  readonly #capacity: number;
  #pending = false;

  /** A palette of `columns` by `rows` colors. */
  constructor(columns = 32, rows = 32) {
    this.#columns = columns;
    this.#capacity = columns * rows;
    const width = columns * BLOCK;
    const height = rows * BLOCK;
    this.#texels = new Uint8Array(width * height * 4);
    this.source = new BufferImageSource({
      resource: this.#texels,
      width,
      height,
      format: "rgba8unorm-srgb",
      alphaMode: "premultiplied-alpha",
      scaleMode: "nearest",
      autoGenerateMipmaps: false,
      autoGarbageCollect: false,
      label: "draw list colors",
    });
  }

  /** Colors held. */
  get size(): number {
    return this.#textures.size;
  }

  /**
   * A one-texel texture of the straight sRGB color `r, g, b` (each 0 to 1),
   * or undefined once the palette is full.
   */
  get(r: number, g: number, b: number): Texture | undefined {
    const key = (srgb8(r) << 16) | (srgb8(g) << 8) | srgb8(b);
    const held = this.#textures.get(key);
    if (held || this.#textures.size >= this.#capacity) return held;

    const slot = this.#textures.size;
    const x = (slot % this.#columns) * BLOCK;
    const y = Math.floor(slot / this.#columns) * BLOCK;
    // The whole block takes the color, so a fragment that samples just past
    // the middle texel, as one on the quad's very edge may, still finds it.
    const width = this.source.width;
    for (let dy = 0; dy < BLOCK; dy++) {
      for (let dx = 0; dx < BLOCK; dx++) {
        const at = ((y + dy) * width + x + dx) * 4;
        this.#texels[at] = key >> 16;
        this.#texels[at + 1] = (key >> 8) & 0xff;
        this.#texels[at + 2] = key & 0xff;
        this.#texels[at + 3] = 255;
      }
    }
    this.#pending = true;
    const texture = new Texture({
      source: this.source,
      frame: new Rectangle(x + 1, y + 1, 1, 1),
      label: `color #${key.toString(16).padStart(6, "0")}`,
    });
    this.#textures.set(key, texture);
    return texture;
  }

  /** Uploads the colors added since the last call. */
  flush(): void {
    if (!this.#pending) return;
    this.#pending = false;
    this.source.update();
  }

  destroy(): void {
    for (const texture of this.#textures.values()) texture.destroy(false);
    this.#textures.clear();
    this.source.destroy();
  }
}

function srgb8(c: number): number {
  return Math.round(Math.min(1, Math.max(0, c)) * 255);
}
