/** How far two renderers' frames of the same scene are apart. */

export interface FrameDiff {
  /** Pixels whose largest RGB channel difference exceeds the tolerance. */
  differing: number;
  /** The largest RGB channel difference anywhere. */
  maxDelta: number;
  /** Each pixel's largest RGB channel difference, averaged over the frame. */
  meanDelta: number;
  /** Bounds of the differing pixels, or none when no pixel differs. */
  bounds: { x: number; y: number; width: number; height: number } | null;
}

export interface DiffOptions {
  /** A channel difference allowed per pixel; 2 by default. */
  tolerance?: number;
  /**
   * RGBA8 of the same size to draw the differing pixels into, from yellow
   * (slight) to red; the rest is left transparent.
   */
  heatmap?: Uint8ClampedArray;
}

/** Compares two RGBA8 frames of `width` by `height`, ignoring alpha. */
export function diffFrames(
  a: Uint8ClampedArray,
  b: Uint8ClampedArray,
  width: number,
  height: number,
  { tolerance = 2, heatmap }: DiffOptions = {},
): FrameDiff {
  const bytes = width * height * 4;
  if (a.length !== bytes || b.length !== bytes) {
    throw new Error(`Frames of ${a.length} and ${b.length} bytes, not ${width}×${height}`);
  }
  if (heatmap && heatmap.length !== bytes) {
    throw new Error(`A heatmap of ${heatmap.length} bytes, not ${width}×${height}`);
  }
  let differing = 0;
  let maxDelta = 0;
  let total = 0;
  let [minX, minY, maxX, maxY] = [width, height, -1, -1];
  for (let y = 0, i = 0; y < height; y++) {
    for (let x = 0; x < width; x++, i += 4) {
      const delta = Math.max(
        Math.abs(a[i] - b[i]),
        Math.abs(a[i + 1] - b[i + 1]),
        Math.abs(a[i + 2] - b[i + 2]),
      );
      total += delta;
      maxDelta = Math.max(maxDelta, delta);
      const differs = delta > tolerance;
      if (differs) {
        differing++;
        minX = Math.min(minX, x);
        minY = Math.min(minY, y);
        maxX = Math.max(maxX, x);
        maxY = Math.max(maxY, y);
      }
      if (heatmap) {
        heatmap[i] = differs ? 255 : 0;
        heatmap[i + 1] = differs ? 255 - delta : 0;
        heatmap[i + 2] = 0;
        heatmap[i + 3] = differs ? 255 : 0;
      }
    }
  }
  const bounds =
    differing === 0 ? null : { x: minX, y: minY, width: maxX - minX + 1, height: maxY - minY + 1 };
  const pixels = width * height;
  return { differing, maxDelta, meanDelta: pixels === 0 ? 0 : total / pixels, bounds };
}
