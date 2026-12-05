import tilesTextureUrl from "../../../assets/textures/tiles.png?url";
import uiTextureUrl from "../../../assets/textures/ui.png?url";
import unitsTextureUrl from "../../../assets/textures/units.png?url";
import unitsSpentTextureUrl from "../../../assets/textures/units_spent.png?url";
import type { TextureKey } from "#/wasm/awbrn_wasm.js";

/**
 * The engine's assets, keyed by the path the engine asks for, at the
 * root-relative URLs Vite gives them. The worker makes them absolute with
 * `resolveGameAssets` before the engine sees them.
 */
const textureUrls = {
  "textures/tiles.png": tilesTextureUrl,
  "textures/units.png": unitsTextureUrl,
  "textures/units_spent.png": unitsSpentTextureUrl,
  "textures/ui.png": uiTextureUrl,
} satisfies Record<TextureKey, string>;

export const gameAssetPaths: ReadonlyMap<TextureKey, string> = new Map(
  Object.entries(textureUrls) as [TextureKey, string][],
);
