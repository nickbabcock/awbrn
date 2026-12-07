/** The renderer this page draws the board with, read once on the main thread. */
import type { EngineBuild } from "./engine_loader.ts";
import { RENDERER_STORAGE_KEY, resolveRendererMode } from "./renderer_mode.ts";
import type { RendererCapabilities, RendererMode } from "./renderer_mode.ts";

/** What this page's browser can draw with, once probed. */
let probed: RendererCapabilities | undefined;

/**
 * Whether this browser can give a canvas WebGL2, and has WebGPU. Probed
 * once a page: the probe makes a WebGL2 context, and the answer holds.
 */
export function probeRendererCapabilities(): RendererCapabilities {
  if (probed) return probed;
  const webgpu = typeof navigator !== "undefined" && "gpu" in navigator && !!navigator.gpu;
  let webgl2 = false;
  try {
    const gl = new OffscreenCanvas(1, 1).getContext("webgl2");
    webgl2 = gl !== null;
    gl?.getExtension("WEBGL_lose_context")?.loseContext();
  } catch {
    // No OffscreenCanvas, or no WebGL2: Pixi cannot draw here.
  }
  probed = { webgl2, webgpu };
  return probed;
}

/**
 * The mode `?renderer=` or the stored choice asks for, as near as this
 * browser can draw it. Pixi where the page cannot tell, as on the server.
 */
export function chooseRendererMode(): RendererMode {
  if (typeof window === "undefined" || !window.location) return "pixi";
  let stored: string | null = null;
  try {
    stored = window.localStorage?.getItem(RENDERER_STORAGE_KEY) ?? null;
  } catch {
    // Storage can be refused; the query and the default still decide.
  }
  return resolveRendererMode(window.location.search, stored, probeRendererCapabilities());
}

/** The wasm build a mode draws with. */
export function engineBuildFor(mode: RendererMode): EngineBuild {
  return mode === "pixi" ? "pixi" : "bevy";
}
