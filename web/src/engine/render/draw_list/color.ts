/**
 * sRGB and linear light, for a renderer that tints and blends in linear light
 * as Bevy does, with sRGB textures and an sRGB target doing the conversions.
 */

/** An sRGB channel in [0, 1] to linear light. */
export function srgbToLinear(c: number): number {
  return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
}

/** A linear channel in [0, 1] to sRGB. */
export function linearToSrgb(l: number): number {
  return l <= 0.0031308 ? l * 12.92 : 1.055 * l ** (1 / 2.4) - 0.055;
}

const clamp01 = (x: number) => Math.min(Math.max(x, 0), 1);

/** Each sRGB byte in linear light. */
export const SRGB8_TO_LINEAR = Float32Array.from({ length: 256 }, (_, i) => srgbToLinear(i / 255));

/** A linear channel to the nearest sRGB byte. */
export function linearToSrgb8(l: number): number {
  return Math.round(linearToSrgb(clamp01(l)) * 255);
}

/**
 * A straight-alpha sRGB tint as a renderer that multiplies in linear light
 * takes it: linear 0xRRGGBB, each channel to the nearest byte. The alpha
 * stays as it is.
 */
export function linearTint(r: number, g: number, b: number): number {
  const byte = (c: number) => Math.round(srgbToLinear(clamp01(c)) * 255);
  return (byte(r) << 16) | (byte(g) << 8) | byte(b);
}

let premultiplied: Uint8Array | undefined;

/** sRGB byte `c` at alpha byte `a`, premultiplied in linear light: at `a << 8 | c`. */
function premultiplyTable(): Uint8Array {
  if (!premultiplied) {
    premultiplied = new Uint8Array(256 * 256);
    for (let a = 0; a < 256; a++) {
      for (let c = 0; c < 256; c++) {
        premultiplied[(a << 8) | c] = linearToSrgb8((SRGB8_TO_LINEAR[c] * a) / 255);
      }
    }
  }
  return premultiplied;
}

/**
 * Straight-alpha sRGB RGBA8 premultiplied in linear light and encoded back to
 * sRGB, as an `rgba8unorm-srgb` texture with premultiplied alpha holds it:
 * the GPU decodes each texel to linear color times alpha. Writes to `out`,
 * which may be `rgba8` itself.
 */
export function premultiplyLinear(
  rgba8: Uint8Array,
  out: Uint8Array = new Uint8Array(rgba8.length),
): Uint8Array {
  const table = premultiplyTable();
  for (let i = 0; i < rgba8.length; i += 4) {
    const row = rgba8[i + 3] << 8;
    out[i] = table[row | rgba8[i]];
    out[i + 1] = table[row | rgba8[i + 1]];
    out[i + 2] = table[row | rgba8[i + 2]];
    out[i + 3] = rgba8[i + 3];
  }
  return out;
}
