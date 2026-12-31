import { readFileSync } from "node:fs";
import { defineProject } from "vitest/config";

/**
 * The tests that do not need the worker's runtime: logic, and what the page's
 * components draw, rendered to markup. A test runs here unless it is named
 * `*.worker.test.ts`.
 */
export default defineProject({
  plugins: [
    {
      // As in a worker, importing a `.wasm` file gives a compiled module.
      name: "wasm-module",
      enforce: "pre",
      load(id) {
        if (!id.endsWith(".wasm")) return null;
        const bytes = readFileSync(id).toString("base64");
        return `export default new WebAssembly.Module(Buffer.from("${bytes}", "base64"));`;
      },
    },
  ],
  resolve: {
    tsconfigPaths: true,
  },
  test: {
    name: "node",
    environment: "node",
    include: ["src/**/*.test.{ts,tsx}"],
    exclude: ["src/**/*.worker.test.ts"],
  },
});
