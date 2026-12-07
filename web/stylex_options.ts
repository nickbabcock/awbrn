import { fileURLToPath } from "node:url";

const srcDir = fileURLToPath(new URL("./src", import.meta.url));

/**
 * StyleX's options, for the build and for the tests that render the page's
 * components, so both name and layer each style the same.
 */
export function stylexOptions({ dev }: { dev: boolean }) {
  return {
    // Temporary workaround for StyleX theme-file alias resolution.
    // Upstream: https://github.com/facebook/stylex/issues/40
    aliases: {
      "#/*": `${srcDir}/*`,
    },
    useCSSLayers: true,
    // Astryx ships its own precompiled atomic classes ("x" + hash). StyleX
    // hashes by property and value, so an app rule identical to one of them
    // would share its class name, land in the app's later layers and outrank
    // the theme's component overrides. A distinct prefix keeps the two sets
    // of classes apart.
    classNamePrefix: "a",
    dev,
    runtimeInjection: false,
  };
}
