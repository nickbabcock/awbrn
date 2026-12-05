import { describe, expect, it } from "vitest";
import { resolveRendererMode } from "./renderer_mode.ts";
import type { RendererCapabilities } from "./renderer_mode.ts";

const both: RendererCapabilities = { webgl2: true, webgpu: true };
const webgl2Only: RendererCapabilities = { webgl2: true, webgpu: false };
const webgpuOnly: RendererCapabilities = { webgl2: false, webgpu: true };
const neither: RendererCapabilities = { webgl2: false, webgpu: false };

describe("resolveRendererMode", () => {
  it("takes the query over the stored choice over Pixi", () => {
    expect(resolveRendererMode("?renderer=bevy", "compare", both)).toBe("bevy");
    expect(resolveRendererMode("", "compare", both)).toBe("compare");
    expect(resolveRendererMode(new URLSearchParams("x=1"), null, both)).toBe("pixi");
  });

  it("ignores what it does not know", () => {
    expect(resolveRendererMode("?renderer=webgl", "canvas", both)).toBe("pixi");
    expect(resolveRendererMode("?renderer=nope", "bevy", both)).toBe("bevy");
  });

  it("falls back to what the browser can draw", () => {
    expect(resolveRendererMode("?renderer=pixi", null, webgpuOnly)).toBe("bevy");
    expect(resolveRendererMode("?renderer=bevy", null, webgl2Only)).toBe("pixi");
    expect(resolveRendererMode("?renderer=compare", null, webgl2Only)).toBe("pixi");
    expect(resolveRendererMode("?renderer=compare", null, webgpuOnly)).toBe("bevy");
    expect(resolveRendererMode("?renderer=bevy", null, neither)).toBe("pixi");
    expect(resolveRendererMode("", null, neither)).toBe("pixi");
  });
});
