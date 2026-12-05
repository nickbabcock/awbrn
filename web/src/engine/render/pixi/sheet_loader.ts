/**
 * The texture sheets the draw list names by key, fetched and decoded by the
 * backend rather than sent through the draw list.
 */
import { premultiplyLinear } from "../draw_list/color.ts";
import type { TextureKey } from "../draw_list/protocol.ts";

/**
 * A decoded sheet as an `rgba8unorm-srgb` texture with premultiplied alpha
 * holds it: premultiplied in linear light and encoded back to sRGB, top row
 * first. See `premultiplyLinear`.
 */
export interface SheetPixels {
  width: number;
  height: number;
  premultiplied: Uint8Array;
}

/**
 * Starts fetching and decoding every sheet at once, so they are ready by the
 * time the draw list names them, as the engine loads. Each promise settles on
 * its own; a sheet that fails rejects only its own.
 */
export function loadSheets(
  urls: ReadonlyMap<TextureKey, string>,
): Map<TextureKey, Promise<SheetPixels>> {
  const reader = new StraightReader();
  const sheets = new Map(Array.from(urls, ([key, url]) => [key, loadSheet(url, reader)]));
  void Promise.allSettled(sheets.values()).then(() => reader.release());
  return sheets;
}

/** Waits for every sheet, leaving out the ones that failed, which are logged. */
export async function settleSheets(
  sheets: ReadonlyMap<TextureKey, Promise<SheetPixels>>,
): Promise<Map<TextureKey, SheetPixels>> {
  const settled = new Map<TextureKey, SheetPixels>();
  await Promise.all(
    Array.from(sheets, async ([key, pending]) => {
      try {
        settled.set(key, await pending);
      } catch (error) {
        console.error(`Failed to load the ${key} sheet:`, error);
      }
    }),
  );
  return settled;
}

async function loadSheet(url: string, reader: StraightReader): Promise<SheetPixels> {
  const response = await fetch(url);
  if (!response.ok) {
    throw new Error(`${url}: ${response.status} ${response.statusText}`);
  }
  const bitmap = await createImageBitmap(await response.blob(), {
    premultiplyAlpha: "none",
    colorSpaceConversion: "none",
  });
  try {
    const texels = reader.read(bitmap);
    // In place, so only the premultiplied copy is kept.
    return {
      width: bitmap.width,
      height: bitmap.height,
      premultiplied: premultiplyLinear(texels, texels),
    };
  } finally {
    bitmap.close();
  }
}

/**
 * Reads bitmaps' texels exactly as decoded. A 2D canvas would premultiply
 * them in sRGB on the way and round away the color of faint texels, which
 * the renderer must premultiply in linear light instead, as Bevy blends. A
 * WebGL2 texture keeps them straight, and reading it back through a
 * framebuffer gives them byte for byte. One context serves every sheet.
 */
class StraightReader {
  #gl: WebGL2RenderingContext | null | undefined;

  read(bitmap: ImageBitmap): Uint8Array {
    this.#gl ??= new OffscreenCanvas(1, 1).getContext("webgl2");
    const gl = this.#gl;
    if (!gl) throw new Error("Decoding a texture sheet needs WebGL2");
    const { width, height } = bitmap;
    const texture = gl.createTexture();
    const framebuffer = gl.createFramebuffer();
    try {
      gl.bindTexture(gl.TEXTURE_2D, texture);
      gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
      gl.pixelStorei(gl.UNPACK_COLORSPACE_CONVERSION_WEBGL, gl.NONE);
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, bitmap);
      gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, texture, 0);
      if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) {
        throw new Error("Cannot read a texture sheet back");
      }
      const rgba8 = new Uint8Array(width * height * 4);
      gl.pixelStorei(gl.PACK_ALIGNMENT, 1);
      // A framebuffer's rows run as the texture's do: row 0 is the image's top.
      gl.readPixels(0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, rgba8);
      return rgba8;
    } finally {
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.deleteFramebuffer(framebuffer);
      gl.deleteTexture(texture);
    }
  }

  /** Gives the context back once every sheet is read. */
  release(): void {
    this.#gl?.getExtension("WEBGL_lose_context")?.loseContext();
    this.#gl = undefined;
  }
}
