import { defineProject } from "vitest/config";

export default defineProject({
  test: {
    name: "node",
    environment: "node",
    include: [
      "src/canvas_courier/ring_buffer.test.ts",
      "src/canvas_courier/host.test.ts",
      "src/engine/render/**/*.test.ts",
      "src/engine/seated_small_map_image.test.ts",
      "src/engine/worker_module.test.ts",
    ],
  },
});
