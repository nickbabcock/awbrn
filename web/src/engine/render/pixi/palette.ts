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
 *
 * A full palette lets go of the colors no node draws any more, so a worker
 * that draws board after board, or a color that changes over time, does not
 * run out of slots.
 */
import { BufferImageSource, Rectangle, Texture } from "pixi.js";

/** Each color fills a block this many texels a side and is cut from its middle texel. */
const BLOCK = 3;

export class ColorPalette {
  readonly source: BufferImageSource;
  readonly #texels: Uint8Array;
  /** Each color held, by its 8-bit sRGB key, and the slot it fills. */
  readonly #colors = new Map<number, { texture: Texture; slot: number }>();
  /** Slots a color was let go of from, filled again first. */
  readonly #free: number[] = [];
  /** Slots filled at least once, from the first. */
  #used = 0;
  readonly #columns: number;
  readonly #capacity: number;
  #pending = false;
  /** Whether a full palette has looked for colors to let go of since the last flush. */
  #looked = false;
  #warnedFull = false;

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
    return this.#colors.size;
  }

  /**
   * A one-texel texture of the straight sRGB color `r, g, b` (each 0 to 1).
   * A full palette first lets go of every color whose texture is not among
   * `inUse`, asked for only then and at most once a frame (between flushes);
   * still full, it gives undefined, and says so once.
   */
  get(r: number, g: number, b: number, inUse: () => Iterable<Texture>): Texture | undefined {
    const key = (srgb8(r) << 16) | (srgb8(g) << 8) | srgb8(b);
    const held = this.#colors.get(key);
    if (held) return held.texture;
    let slot = this.#take();
    if (slot === undefined && !this.#looked) {
      this.#looked = true;
      this.#letGoBut(new Set(inUse()));
      slot = this.#take();
    }
    if (slot === undefined) {
      if (!this.#warnedFull) {
        this.#warnedFull = true;
        console.warn(
          `The palette's ${this.#capacity} colors are all drawn: further flat colors are ` +
            `tinted in 8 bits, which bands dark ones`,
        );
      }
      return undefined;
    }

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
    this.#colors.set(key, { texture, slot });
    return texture;
  }

  /** Uploads the colors added since the last call; a frame's end. */
  flush(): void {
    this.#looked = false;
    if (!this.#pending) return;
    this.#pending = false;
    this.source.update();
  }

  destroy(): void {
    this.#letGoBut(new Set());
    this.source.destroy();
  }

  /** A slot to fill: one let go of, or the next never filled. */
  #take(): number | undefined {
    return this.#free.pop() ?? (this.#used < this.#capacity ? this.#used++ : undefined);
  }

  /** Lets go of every color whose texture is not in `kept`, freeing its slot. */
  #letGoBut(kept: ReadonlySet<Texture>): void {
    for (const [key, { texture, slot }] of this.#colors) {
      if (kept.has(texture)) continue;
      texture.destroy(false);
      this.#colors.delete(key);
      this.#free.push(slot);
    }
  }
}

function srgb8(c: number): number {
  return Math.round(Math.min(1, Math.max(0, c)) * 255);
}
