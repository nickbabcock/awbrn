/**
 * Shows a scene drawn in linear light, as Bevy draws it.
 *
 * The scene is drawn into an sRGB render texture, so the GPU decodes every
 * texel it blends onto to linear light and encodes the result back, as it
 * does for Bevy's sRGB target. A canvas's own buffer cannot be sRGB in
 * WebGL, so a last pass lays the scene over the clear color and encodes it
 * to the canvas, opaque, as Bevy's canvas is.
 *
 * A prescaled scene (the draw list view's `prescaled`) is drawn into a
 * target of its own instead, a texel a pixel, which the last pass filters
 * onto the canvas in linear light, as Bevy's sharp view
 * (crates/awbrn-client/src/sharp_view.rs and sharp_view/filter.wgsl) does.
 */
import { Container, Mesh, MeshGeometry, RenderTexture, Shader, UniformGroup } from "pixi.js";
import type { Renderer } from "pixi.js";
import { srgbToLinear } from "../draw_list/color.ts";

const vertex = `#version 300 es
in vec2 aPosition;
in vec2 aUV;
out vec2 vUV;

void main() {
  // The triangle covers the whole of clip space; aUV is unused.
  vUV = aUV;
  gl_Position = vec4(aPosition, 0.0, 1.0);
}`;

const fragment = `#version 300 es
precision highp float;

uniform highp sampler2D uScene;
uniform vec3 uClear;
in vec2 vUV;
out vec4 finalColor;

vec3 encode(vec3 l) {
  return mix(l * 12.92, 1.055 * pow(l, vec3(1.0 / 2.4)) - 0.055, step(vec3(0.0031308), l));
}

void main() {
  ivec2 size = textureSize(uScene, 0);
  // Pixi draws a texture with its top in row 0, and the canvas's row 0 is at
  // its bottom.
  ivec2 at = ivec2(gl_FragCoord.xy);
  vec4 scene = texelFetch(uScene, ivec2(at.x, size.y - 1 - at.y), 0);
  // Premultiplied over the clear color, which is what blending onto a target
  // cleared to it gives.
  vec3 linear = scene.rgb + uClear * (1.0 - scene.a);
  finalColor = vec4(encode(clamp(linear, 0.0, 1.0)), 1.0);
}`;

// The filter of Bevy's sharp view (crates/awbrn-client/src/sharp_view/
// filter.wgsl), step for step: each device pixel blends the two texels
// either side of its middle, on each axis, by how much of it each covers.
const sharpFragment = `#version 300 es
precision highp float;

uniform highp sampler2D uScene;
uniform vec3 uClear;
uniform vec2 uOffset;
uniform float uRatio;
uniform float uCanvasHeight;
in vec2 vUV;
out vec4 finalColor;

vec3 encode(vec3 l) {
  return mix(l * 12.92, 1.055 * pow(l, vec3(1.0 / 2.4)) - 0.055, step(vec3(0.0031308), l));
}

vec4 texel(ivec2 at, ivec2 size) {
  return texelFetch(uScene, clamp(at, ivec2(0), size - 1), 0);
}

void main() {
  ivec2 size = textureSize(uScene, 0);
  // This pixel's middle, in device pixels down from the canvas's top left,
  // then in the target's pixels, whose row 0 is its top, and the texels
  // whose middles are either side of it.
  vec2 canvas = vec2(gl_FragCoord.x, uCanvasHeight - gl_FragCoord.y);
  vec2 at = (canvas - uOffset) * uRatio - 0.5;
  vec2 low = floor(at);
  // How much of a device pixel uRatio texels wide the far texel covers.
  vec2 t = clamp((at - low - 0.5) / uRatio + 0.5, 0.0, 1.0);
  ivec2 i = ivec2(low);
  vec4 top = mix(texel(i, size), texel(i + ivec2(1, 0), size), t.x);
  vec4 bottom = mix(texel(i + ivec2(0, 1), size), texel(i + ivec2(1, 1), size), t.x);
  vec4 scene = mix(top, bottom, t.y);
  vec3 linear = scene.rgb + uClear * (1.0 - scene.a);
  finalColor = vec4(encode(clamp(linear, 0.0, 1.0)), 1.0);
}`;

/** Where a prescaled scene is drawn, and how it lies on the canvas. */
export interface SharpPlacement {
  /** The target's size. */
  width: number;
  height: number;
  /** Target pixels per canvas device pixel. */
  ratio: number;
  /** Device pixels from the canvas's top left to the target's. */
  offset: readonly [number, number];
}

/** A triangle over the whole of clip space. */
function fullScreenGeometry(): MeshGeometry {
  return new MeshGeometry({
    positions: new Float32Array([-1, -1, 3, -1, -1, 3]),
    uvs: new Float32Array([0, 0, 2, 0, 0, 2]),
    indices: new Uint32Array([0, 1, 2]),
  });
}

/** `shader` drawn over the whole canvas, as `geometry` covers it. */
function fullScreenQuad(geometry: MeshGeometry, shader: Shader): Container {
  const quad = new Mesh({ geometry, shader });
  quad.blendMode = "none";
  return quad;
}

/** The prescaled scene's target and the pass that filters it down. */
class SharpPass {
  readonly target: RenderTexture;
  readonly stage = new Container();
  readonly uniforms = new UniformGroup({
    uClear: { value: new Float32Array(3), type: "vec3<f32>" },
    uOffset: { value: new Float32Array(2), type: "vec2<f32>" },
    uRatio: { value: 1, type: "f32" },
    uCanvasHeight: { value: 1, type: "f32" },
  });
  readonly #shader: Shader;

  constructor(width: number, height: number, geometry: MeshGeometry) {
    this.target = RenderTexture.create({
      width,
      height,
      format: "rgba8unorm-srgb",
      antialias: false,
      autoGenerateMipmaps: false,
      scaleMode: "nearest",
      resolution: 1,
      dynamic: true,
      label: "prescaled scene",
    });
    this.#shader = Shader.from({
      gl: { vertex, fragment: sharpFragment },
      resources: { uScene: this.target.source, sharpUniforms: this.uniforms },
    });
    this.stage.addChild(fullScreenQuad(geometry, this.#shader));
  }

  place(placement: SharpPlacement, canvasHeight: number, clear: Float32Array): void {
    const { width, height } = this.target;
    if (width !== placement.width || height !== placement.height) {
      this.target.resize(placement.width, placement.height, 1);
    }
    const u = this.uniforms.uniforms;
    (u.uOffset as Float32Array).set(placement.offset);
    (u.uClear as Float32Array).set(clear);
    u.uRatio = placement.ratio;
    u.uCanvasHeight = canvasHeight;
    this.uniforms.update();
  }

  /** Frees all but the full-screen geometry, which the presenter keeps. */
  destroy(): void {
    this.stage.destroy({ children: true });
    // Its bind group lets go of the target first, which Pixi warns of otherwise.
    this.#shader.destroy();
    this.target.destroy(true);
  }
}

export class LinearPresenter {
  /** What the scene is drawn into: linear light in, sRGB texels stored. */
  readonly target: RenderTexture;
  readonly #stage = new Container();
  /** The one full-screen triangle every pass draws. */
  readonly #geometry = fullScreenGeometry();
  readonly #uniforms = new UniformGroup({
    uClear: { value: new Float32Array(3), type: "vec3<f32>" },
  });
  readonly #shader: Shader;
  #sharp: SharpPass | undefined;
  #placement: SharpPlacement | null = null;

  constructor(
    private readonly renderer: Renderer,
    width: number,
    height: number,
  ) {
    this.target = RenderTexture.create({
      width,
      height,
      format: "rgba8unorm-srgb",
      antialias: false,
      autoGenerateMipmaps: false,
      scaleMode: "nearest",
      resolution: 1,
      dynamic: true,
      label: "linear scene",
    });
    this.#shader = Shader.from({
      gl: { vertex, fragment },
      resources: { uScene: this.target.source, presentUniforms: this.#uniforms },
    });
    this.#stage.addChild(fullScreenQuad(this.#geometry, this.#shader));
  }

  /** Paints the canvas outside the scene in this straight-alpha sRGB color. */
  setClearColor([r, g, b]: readonly number[]): void {
    const clear = this.#uniforms.uniforms.uClear as Float32Array;
    clear[0] = srgbToLinear(r);
    clear[1] = srgbToLinear(g);
    clear[2] = srgbToLinear(b);
    this.#uniforms.update();
    if (this.#sharp && this.#placement) {
      this.#sharp.place(this.#placement, this.target.height, clear);
    }
  }

  /**
   * Draws the scene prescaled, into a target `placement` describes, or
   * straight onto the canvas again when `null`, which frees that target.
   */
  setSharp(placement: SharpPlacement | null): void {
    this.#placement = placement;
    if (!placement) {
      this.#sharp?.destroy();
      this.#sharp = undefined;
      return;
    }
    this.#sharp ??= new SharpPass(placement.width, placement.height, this.#geometry);
    const clear = this.#uniforms.uniforms.uClear as Float32Array;
    this.#sharp.place(placement, this.target.height, clear);
  }

  resize(width: number, height: number): void {
    this.target.resize(width, height, 1);
  }

  /** Draws `scene` and shows it on the canvas. */
  present(scene: Container): void {
    const target = this.#sharp?.target ?? this.target;
    this.renderer.render({ container: scene, target, clearColor: [0, 0, 0, 0] });
    this.show();
  }

  /** Shows the scene last drawn on the canvas again. */
  show(): void {
    this.renderer.render({ container: this.#sharp?.stage ?? this.#stage });
  }

  destroy(): void {
    this.#sharp?.destroy();
    this.#stage.destroy({ children: true });
    // A mesh leaves its shader to whoever made it; this one goes before the
    // target its bind group holds, as in the sharp pass.
    this.#shader.destroy();
    this.#geometry.destroy();
    this.target.destroy(true);
  }
}
