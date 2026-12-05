/**
 * Shows a scene drawn in linear light, as Bevy draws it.
 *
 * The scene is drawn into an sRGB render texture, so the GPU decodes every
 * texel it blends onto to linear light and encodes the result back, as it
 * does for Bevy's sRGB target. A canvas's own buffer cannot be sRGB in
 * WebGL, so a last pass lays the scene over the clear color and encodes it
 * to the canvas, opaque, as Bevy's canvas is.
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

export class LinearPresenter {
  /** What the scene is drawn into: linear light in, sRGB texels stored. */
  readonly target: RenderTexture;
  readonly #stage = new Container();
  readonly #uniforms = new UniformGroup({
    uClear: { value: new Float32Array(3), type: "vec3<f32>" },
  });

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
    const shader = Shader.from({
      gl: { vertex, fragment },
      resources: { uScene: this.target.source, presentUniforms: this.#uniforms },
    });
    const geometry = new MeshGeometry({
      positions: new Float32Array([-1, -1, 3, -1, -1, 3]),
      uvs: new Float32Array([0, 0, 2, 0, 0, 2]),
      indices: new Uint32Array([0, 1, 2]),
    });
    const quad = new Mesh({ geometry, shader });
    quad.blendMode = "none";
    this.#stage.addChild(quad);
  }

  /** Paints the canvas outside the scene in this straight-alpha sRGB color. */
  setClearColor([r, g, b]: readonly number[]): void {
    const clear = this.#uniforms.uniforms.uClear as Float32Array;
    clear[0] = srgbToLinear(r);
    clear[1] = srgbToLinear(g);
    clear[2] = srgbToLinear(b);
    this.#uniforms.update();
  }

  resize(width: number, height: number): void {
    this.target.resize(width, height, 1);
  }

  /** Draws `scene` and shows it on the canvas. */
  present(scene: Container): void {
    this.renderer.render({ container: scene, target: this.target, clearColor: [0, 0, 0, 0] });
    this.show();
  }

  /** Shows the scene last drawn on the canvas again. */
  show(): void {
    this.renderer.render({ container: this.#stage });
  }

  destroy(): void {
    this.#stage.destroy({ children: true });
    this.target.destroy(true);
  }
}
