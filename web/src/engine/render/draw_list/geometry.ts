/** Where a node's quad lands, as plain numbers for any renderer. */
import { DrawFlags } from "./protocol.ts";
import type { NodeView } from "./protocol.ts";

/** An affine map: x' = a x + c y + tx, y' = b x + d y + ty, as Pixi's `Matrix`. */
export interface Affine {
  a: number;
  b: number;
  c: number;
  d: number;
  tx: number;
  ty: number;
}

/**
 * Writes to `out` the map from a texture frame's texels, `frameWidth` by
 * `frameHeight` with the origin at its top left, to the world: what a sprite
 * with anchor 0 showing that frame takes as its transform.
 *
 * It is the node's transform, after the anchor's offset, the flips within the
 * quad, and the frame stretched to the node's size (the frame's own when 0×0):
 * T · translate(−ax·w, −ay·h) · flips · scale(w / fw, h / fh).
 *
 * For a node that does not tile: one with `TILE_X` or `TILE_Y` repeats its
 * frame rather than stretching it, as `tiledNode` places it.
 */
export function nodeMatrix(
  node: NodeView,
  frameWidth: number,
  frameHeight: number,
  out: Affine,
): Affine {
  const ownSize = node.width === 0 && node.height === 0;
  const w = ownSize ? frameWidth : node.width;
  const h = ownSize ? frameHeight : node.height;
  return placeQuad(node, w, h, w / frameWidth, h / frameHeight, out);
}

/** Where a tiling node lies, and how its frame repeats across it. */
export interface TiledPlacement extends Affine {
  /** The quad's size, in the node's own units. */
  width: number;
  height: number;
  /**
   * One repeat of the frame per this many of its texels along each axis: the
   * tile stretch along an axis that tiles, and the quad's size over the
   * frame's along one that only stretches.
   */
  tileScaleX: number;
  tileScaleY: number;
}

/**
 * Writes to `out` where a node with `TILE_X` or `TILE_Y` lies, as a tiling
 * sprite with anchor 0 and its pattern starting at its top left takes it:
 * T · translate(−ax·w, −ay·h) · flips, over a quad of the node's size. A
 * flip mirrors the pattern too, so it repeats from the far edge, as Bevy
 * flips the UV before it tiles.
 */
export function tiledNode(
  node: NodeView,
  frameWidth: number,
  frameHeight: number,
  out: TiledPlacement,
): TiledPlacement {
  const ownSize = node.width === 0 && node.height === 0;
  const w = ownSize ? frameWidth : node.width;
  const h = ownSize ? frameHeight : node.height;
  placeQuad(node, w, h, 1, 1, out);
  out.width = w;
  out.height = h;
  out.tileScaleX = node.has(DrawFlags.TILE_X) ? node.tileStretch : w / frameWidth;
  out.tileScaleY = node.has(DrawFlags.TILE_Y) ? node.tileStretch : h / frameHeight;
  return out;
}

/**
 * T · translate(−ax·w, −ay·h) · flips · scale(sx, sy), for a quad of `w` by
 * `h` drawn from a space `sx` by `sy` of its units per unit.
 */
function placeQuad(
  node: NodeView,
  w: number,
  h: number,
  scaleX: number,
  scaleY: number,
  out: Affine,
): Affine {
  const flipX = node.has(DrawFlags.FLIP_X);
  const flipY = node.has(DrawFlags.FLIP_Y);
  // In the node's own space, x lands at sx·x + ox, and y likewise.
  const sx = (flipX ? -1 : 1) * scaleX;
  const sy = (flipY ? -1 : 1) * scaleY;
  const ox = (flipX ? w : 0) - node.anchorX * w;
  const oy = (flipY ? h : 0) - node.anchorY * h;
  const { a, b, c, d, tx, ty } = node;
  out.a = a * sx;
  out.b = b * sx;
  out.c = c * sy;
  out.d = d * sy;
  out.tx = a * ox + c * oy + tx;
  out.ty = b * ox + d * oy + ty;
  return out;
}

/**
 * Where a prescaled board is drawn (the view's `prescale`): a target of its
 * own, drawn at the prescale with world (0, 0) at `origin`, a whole target
 * pixel, then filtered onto the canvas, its top left at `offset` device
 * pixels from the canvas's, at `ratio` target pixels per device pixel.
 * `prescaled_target` in `crates/awbrn-client/src/core/view.rs` works it out
 * the same way for Bevy.
 */
export interface PrescaledTarget {
  width: number;
  height: number;
  origin: [number, number];
  ratio: number;
  offset: [number, number];
}

/**
 * The prescaled target for a canvas `width` by `height` device pixels, with
 * world (0, 0) at `canvasOrigin` device pixels from its top left (whole, as
 * the draw list promises), drawn at `scale` device pixels per world unit
 * and prescaled at `prescale`.
 */
export function prescaledTarget(
  width: number,
  height: number,
  canvasOrigin: readonly [number, number],
  scale: number,
  prescale: number,
): PrescaledTarget {
  const ratio = prescale / scale;
  const axis = (canvas: number, at: number) => {
    const origin = Math.ceil(at * ratio);
    // The canvas's top left, in target pixels: in [0, 1).
    const start = origin - at * ratio;
    return {
      origin,
      size: Math.max(1, Math.ceil(start + canvas * ratio)),
      offset: at - origin / ratio,
    };
  };
  const x = axis(width, Math.round(canvasOrigin[0]));
  const y = axis(height, Math.round(canvasOrigin[1]));
  return {
    width: x.size,
    height: y.size,
    origin: [x.origin, y.origin],
    ratio,
    offset: [x.offset, y.offset],
  };
}
