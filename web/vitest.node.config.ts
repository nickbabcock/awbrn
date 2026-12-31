import { defineProject } from "vitest/config";

/**
 * The tests that do not need the worker's runtime: logic, and what the page's
 * components draw, rendered to markup. A test runs here unless it is named
 * `*.worker.test.ts`.
 */
export default defineProject({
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
