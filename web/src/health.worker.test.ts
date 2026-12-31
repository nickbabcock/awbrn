import { exports } from "cloudflare:workers";
import { expect, it } from "vitest";
import { BUILD_ID } from "#/build_id.ts";

it("answers a health check with the build, and no caching", async () => {
  const response = await exports.default.fetch(new Request("https://awbrn.test/api/health"));

  expect(response.status).toBe(200);
  expect(response.headers.get("Cache-Control")).toBe("no-store");
  expect(await response.json()).toEqual({ status: "ok", build: BUILD_ID });
});
