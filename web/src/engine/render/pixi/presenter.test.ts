import { describe, expect, it, vi } from "vitest";
import { Container, DOMAdapter } from "pixi.js";
import type { RenderTexture, WebGLRenderer } from "pixi.js";
import { srgbToLinear } from "../draw_list/color.ts";
import { LinearPresenter } from "./presenter.ts";
import type { SharpPlacement } from "./presenter.ts";

// Pixi asks a WebGL context of its own what precision shaders get; the
// stand-in has none, so they get the default. Nothing here draws.
DOMAdapter.set({ ...DOMAdapter.get(), createCanvas: () => ({ getContext: () => null }) } as never);

/** A presenter on a 64×32 canvas, and what it last drew into and showed. */
function presenter() {
  const render = vi.fn();
  const linear = new LinearPresenter({ render } as unknown as WebGLRenderer, 64, 32);
  const scene = new Container();
  const present = () => {
    linear.present(scene);
    const [[drawn], [shown]] = render.mock.calls.slice(-2) as [
      [{ target: RenderTexture }],
      [{ container: Container }],
    ];
    const pass = shown.container.children[0] as unknown as {
      shader: { resources: Record<string, { uniforms: Record<string, unknown> }> };
    };
    const { presentUniforms, sharpUniforms } = pass.shader.resources;
    return {
      target: drawn.target,
      /** Which pass showed the scene: straight onto the canvas, or filtered from a prescaled target. */
      pass: sharpUniforms ? "sharp" : "straight",
      uniforms: (sharpUniforms ?? presentUniforms)!.uniforms,
    };
  };
  return { linear, present };
}

const size = (target: RenderTexture) => [target.width, target.height];

const placement: SharpPlacement = { width: 43, height: 22, ratio: 1 / 1.53, offset: [-1.4, -0.7] };

describe("LinearPresenter", () => {
  it("draws into one target at a time, and lets go of the other's pixels", () => {
    const { linear, present } = presenter();
    const first = present();
    const straight = first.target;
    expect(first.pass).toBe("straight");
    expect(size(straight)).toEqual([64, 32]);

    linear.setSharp(placement);
    const prescaled = present();
    const sharp = prescaled.target;
    expect(prescaled.pass).toBe("sharp");
    expect(sharp).not.toBe(straight);
    expect(size(sharp)).toEqual([43, 22]);
    expect(size(straight)).toEqual([1, 1]);
    // A canvas resized meanwhile leaves the straight target released.
    linear.resize(80, 40);
    expect(size(straight)).toEqual([1, 1]);

    linear.setSharp(null);
    const back = present();
    expect(back.target).toBe(straight);
    // Shown from the target drawn into, not the released one.
    expect(back.pass).toBe("straight");
    expect(size(straight)).toEqual([80, 40]);
    expect(size(sharp)).toEqual([1, 1]);

    // The sharp pass is kept, and sized again.
    linear.setSharp(placement);
    expect(present().target).toBe(sharp);
    expect(size(sharp)).toEqual([43, 22]);
  });

  it("lays the scene over the clear color in linear light, on the canvas it has", () => {
    const { linear, present } = presenter();
    linear.setClearColor([0.5, 1, 0]);
    const clear = [srgbToLinear(0.5), 1, 0];
    expect(Array.from(present().uniforms.uClear as Float32Array)).toEqual(clear.map(Math.fround));

    linear.setSharp(placement);
    linear.resize(80, 40);
    const { uniforms } = present();
    expect(Array.from(uniforms.uClear as Float32Array)).toEqual(clear.map(Math.fround));
    expect(uniforms.uCanvasHeight).toBe(40);
    expect(uniforms.uRatio).toBe(placement.ratio);

    // A clear color changed on the whole map reaches the letterbox there.
    linear.setClearColor([0, 0.25, 1]);
    const letterbox = [0, srgbToLinear(0.25), 1];
    expect(Array.from(present().uniforms.uClear as Float32Array)).toEqual(
      letterbox.map(Math.fround),
    );
  });
});
