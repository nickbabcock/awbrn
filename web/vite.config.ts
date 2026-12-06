import { cloudflare } from "@cloudflare/vite-plugin";
import { tanstackStart } from "@tanstack/react-start/plugin/vite";
import stylex from "@stylexjs/unplugin";
import react from "@vitejs/plugin-react";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";

const srcDir = fileURLToPath(new URL("./src", import.meta.url));

// The build's name (src/build_id.ts), shared by the page and the worker: one
// build makes both. A deploy may name it. Otherwise it is the commit built, so
// building the same commit again keeps open tabs; a tree with changes the
// commit lacks adds a new name of its own, and without git each build is new.
// A build loads this config more than once, once for each environment it
// makes, so the name is kept in the process's environment, where every load
// reads the first.
process.env.AWBRN_BUILD_ID ||= commitBuilt() ?? crypto.randomUUID();
const buildId = process.env.AWBRN_BUILD_ID;

function commitBuilt(): string | undefined {
  let described: string;
  try {
    described = execFileSync("git", ["describe", "--always", "--dirty", "--abbrev=40"], {
      encoding: "utf8",
      stdio: "pipe",
    }).trim();
  } catch {
    return undefined;
  }
  if (described === "") return undefined;
  return described.endsWith("-dirty") ? `${described}-${crypto.randomUUID()}` : described;
}

// A function, so every config load builds new plugin instances. Vite imports
// the bundled config afresh on each restart and Node never unloads it, so
// plugins created at the module's top level would keep each old server alive.
export default defineConfig(({ command }) => ({
  // The dev server names no build: a page it serves never goes stale.
  define: {
    __AWBRN_BUILD_ID__: JSON.stringify(command === "build" ? buildId : "dev"),
  },
  resolve: {
    tsconfigPaths: true,
  },
  plugins: [
    stylex.vite({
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
      dev: process.env.NODE_ENV === "development",
      runtimeInjection: false,
    }),
    cloudflare({ viteEnvironment: { name: "ssr" } }),
    tanstackStart(),
    react(),
  ],
  // The game worker is a module worker (spawn_worker.ts), built as one, so
  // what it imports only when needed, such as the Bevy build's glue or the
  // renderers' comparison, is a chunk of its own rather than in every page's.
  worker: {
    format: "es" as const,
  },
  server: {
    fs: {
      allow: [".."],
    },
    headers: {
      "Cross-Origin-Embedder-Policy": "require-corp",
      "Cross-Origin-Opener-Policy": "same-origin",
    },
  },
}));
