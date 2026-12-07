/** Which renderer draws the board: chosen by the page's address, or by hand. */

/** Pixi over WebGL2, Bevy over WebGPU, or both side by side to compare. */
export type RendererMode = "pixi" | "bevy" | "compare";

export interface RendererCapabilities {
  webgl2: boolean;
  webgpu: boolean;
}

/** The query parameter that picks a mode. */
export const RENDERER_PARAM = "renderer";
/**
 * The local storage key that picks a mode when the address does not. Nothing
 * in the app writes it: it is a developer's override, set by hand in the
 * browser's console, that lasts across pages and reloads.
 */
export const RENDERER_STORAGE_KEY = "awbrn.renderer";

export function parseRendererMode(value: string | null | undefined): RendererMode | undefined {
  return value === "pixi" || value === "bevy" || value === "compare" ? value : undefined;
}

/**
 * The mode asked for by `?renderer=`, else by the stored choice, else Pixi;
 * then the nearest the browser can draw. Pixi needs WebGL2 and Bevy WebGPU,
 * and comparing needs both; with neither, Pixi is left to report why.
 */
export function resolveRendererMode(
  search: string | URLSearchParams,
  stored: string | null | undefined,
  { webgl2, webgpu }: RendererCapabilities,
): RendererMode {
  const query = new URLSearchParams(search).get(RENDERER_PARAM);
  const wanted = parseRendererMode(query) ?? parseRendererMode(stored) ?? "pixi";
  const pixiOrBevy = webgl2 || !webgpu ? "pixi" : "bevy";
  switch (wanted) {
    case "pixi":
      return pixiOrBevy;
    case "bevy":
      return webgpu ? "bevy" : "pixi";
    case "compare":
      return webgl2 && webgpu ? "compare" : pixiOrBevy;
  }
}
