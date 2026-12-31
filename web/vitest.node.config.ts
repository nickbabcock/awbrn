import { defineProject } from "vitest/config";

/**
 * The tests that need neither the worker nor a DOM: pure logic, and what the
 * page's components draw, rendered to markup.
 */
export default defineProject({
  resolve: {
    tsconfigPaths: true,
  },
  test: {
    name: "node",
    environment: "node",
    include: [
      "src/canvas_courier/ring_buffer.test.ts",
      "src/canvas_courier/host.test.ts",
      "src/engine/game_runner.test.ts",
      "src/engine/render/**/*.test.ts",
      "src/engine/seated_small_map_image.test.ts",
      "src/engine/worker_module.test.ts",
      "src/learn/lesson_map.test.ts",
      "src/matches/components/review_key_rules.test.ts",
      "src/matches/components/review_return.test.ts",
      "src/matches/components/tap_guard.test.ts",
      "src/replay/archive_corpus.test.ts",
      "src/theme/*.test.ts",
      "src/**/*.test.tsx",
    ],
  },
});
