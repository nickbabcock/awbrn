import startHandler from "@tanstack/react-start/server-entry";
import { beforeEach, describe, expect, it, vi } from "vitest";
import worker from "#/server.ts";
import { MAX_REQUEST_BODY_BYTES } from "#/request_body_limit.ts";
import { DEFAULT_CACHE_CONTROL, STRICT_TRANSPORT_SECURITY } from "#/security_headers.ts";

/**
 * Start's answer is stood in for: the worker pool does not compile StyleX, so
 * Start's router cannot load here. The entry that wraps it is the real one.
 * Start's own pages, server routes and server functions were checked against
 * `vite preview` by hand.
 */
const startFetch = vi.spyOn(startHandler, "fetch");

// The tests run the worker as development does, and development fills an
// empty database first: with the map pictures that takes longer than a test
// may, and none of it matters to the headers.
vi.mock("#/auth/dev_seed.server.ts", () => ({ seedDevAccounts: async () => new Map() }));
vi.mock("#/maps/dev_seed.server.ts", () => ({
  seedDevMaps: async () => {},
  attributeDevMaps: async () => {},
}));
vi.mock("#/matchmaking/dev_seed.server.ts", () => ({ seedDevRankedSeeks: async () => {} }));

function expectSiteHeaders(response: Response) {
  expect(response.headers.get("Content-Security-Policy")).toContain("frame-ancestors 'none'");
  expect(response.headers.get("X-Frame-Options")).toBe("DENY");
  expect(response.headers.get("X-Content-Type-Options")).toBe("nosniff");
  expect(response.headers.get("Cross-Origin-Embedder-Policy")).toBe("require-corp");
  expect(response.headers.get("Cross-Origin-Opener-Policy")).toBe("same-origin");
  expect(response.headers.get("Strict-Transport-Security")).toBe(STRICT_TRANSPORT_SECURITY);
}

/**
 * The worker's own entry, not the function it calls: a change that left the
 * entry unwrapped would leave every response bare.
 */
describe("the worker entry", () => {
  beforeEach(() => {
    startFetch.mockReset();
  });

  it("gives what Start answers the site headers and keeps a page out of caches", async () => {
    startFetch.mockResolvedValueOnce(
      new Response("<!doctype html>", { headers: { "Content-Type": "text/html; charset=utf-8" } }),
    );

    const response = await worker.fetch(new Request("https://awbrn.example/about"));

    expect(startFetch).toHaveBeenCalledOnce();
    expect(response.headers.get("Content-Security-Policy")).toContain("default-src 'self'");
    expect(response.headers.get("Content-Type")).toBe("text/html; charset=utf-8");
    expectSiteHeaders(response);
    expect(response.headers.get("Cache-Control")).toBe(DEFAULT_CACHE_CONTROL);
    expect(await response.text()).toBe("<!doctype html>");
  });

  it("keeps the caching a server route asks for", async () => {
    startFetch.mockResolvedValueOnce(
      new Response("png", {
        headers: { "Cache-Control": "public, max-age=31536000, immutable" },
      }),
    );

    const response = await worker.fetch(
      new Request("https://awbrn.example/api/maps/img/abc/small.png"),
    );

    expectSiteHeaders(response);
    expect(response.headers.get("Cache-Control")).toBe("public, max-age=31536000, immutable");
  });

  it("gives a malformed address the site headers", async () => {
    const response = await worker.fetch(new Request("https://awbrn.example/%ZZ"));

    expect(response.status).toBe(400);
    expect(startFetch).not.toHaveBeenCalled();
    expectSiteHeaders(response);
  });

  it("refuses a body past the site's limit before Start reads it", async () => {
    const response = await worker.fetch(
      new Request("https://awbrn.example/_serverFn/x", {
        method: "POST",
        body: "x".repeat(MAX_REQUEST_BODY_BYTES + 1),
      }),
    );

    expect(response.status).toBe(413);
    expect(startFetch).not.toHaveBeenCalled();
    expectSiteHeaders(response);
  });

  it("refuses a socket asked for by a page of another site", async () => {
    for (const path of ["/api/player/ws", "/api/matches/m000000000001/ws"]) {
      const response = await worker.fetch(
        new Request(`https://awbrn.example${path}`, {
          headers: { Upgrade: "websocket", Origin: "https://evil.example" },
        }),
      );

      expect(response.status, path).toBe(403);
      expectSiteHeaders(response);
    }
  });

  it("gives a refused socket the site headers", async () => {
    const response = await worker.fetch(
      new Request("https://awbrn.example/api/player/ws", {
        headers: { Upgrade: "websocket", Origin: "https://awbrn.example" },
      }),
    );

    expect(response.status).toBe(401);
    expect(startFetch).not.toHaveBeenCalled();
    expectSiteHeaders(response);
  });
});
