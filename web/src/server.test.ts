import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";

describe("a socket upgrade the worker is sent", () => {
  it("is refused from a page of another site, before anything else is asked", async () => {
    for (const path of ["/api/player/ws", "/api/matches/m00000000001/ws"]) {
      const response = await SELF.fetch(`https://awbrn.test${path}`, {
        headers: { Upgrade: "websocket", Origin: "https://evil.example" },
      });
      expect(response.status, path).toBe(403);
    }
  });

  it("goes on from the site's own page", async () => {
    // Signed out, so it is refused as somebody signed out, past the check.
    const response = await SELF.fetch("https://awbrn.test/api/player/ws", {
      headers: { Upgrade: "websocket", Origin: "https://awbrn.test" },
    });
    expect(response.status).toBe(401);
  });
});
