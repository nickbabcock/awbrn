import { describe, expect, it } from "vitest";
import {
  CONTENT_SECURITY_POLICY,
  CSP_REPORT_PATH,
  DEFAULT_CACHE_CONTROL,
  PAGE_POLICY_HEADER,
  PERMISSIONS_POLICY,
  STRICT_TRANSPORT_SECURITY,
  createCspNonce,
  pageContentSecurityPolicy,
  withSecurityHeaders,
} from "./security_headers.ts";

function expectSiteHeaders(headers: Headers) {
  expect(headers.get("Cross-Origin-Embedder-Policy")).toBe("require-corp");
  expect(headers.get("Cross-Origin-Opener-Policy")).toBe("same-origin");
  expect(headers.get("Content-Security-Policy")).toBe("frame-ancestors 'none'");
  expect(headers.get("X-Frame-Options")).toBe("DENY");
  expect(headers.get("X-Content-Type-Options")).toBe("nosniff");
  expect(headers.get("Referrer-Policy")).toBe("strict-origin-when-cross-origin");
  expect(headers.get("Permissions-Policy")).toBe(PERMISSIONS_POLICY);
}

describe("withSecurityHeaders", () => {
  it("gives a page every site header and keeps it out of caches", async () => {
    const response = withSecurityHeaders(
      new Request("https://awbrn.example/matches"),
      new Response("<!doctype html><p>hi</p>", {
        status: 200,
        headers: { "Content-Type": "text/html; charset=utf-8" },
      }),
    );

    expectSiteHeaders(response.headers);
    expect(response.headers.get("Content-Security-Policy")).toBe(CONTENT_SECURITY_POLICY);
    expect(response.headers.get("Strict-Transport-Security")).toBe(STRICT_TRANSPORT_SECURITY);
    expect(response.headers.get("Cache-Control")).toBe(DEFAULT_CACHE_CONTROL);
    expect(response.headers.get("Content-Type")).toBe("text/html; charset=utf-8");
    expect(response.status).toBe(200);
    expect(await response.text()).toBe("<!doctype html><p>hi</p>");
  });

  it("keeps the caching a response asks for", () => {
    const response = withSecurityHeaders(
      new Request("https://awbrn.example/api/maps/img/abc/small.png"),
      new Response("png", {
        headers: {
          "Cache-Control": "public, max-age=31536000, immutable",
          "Content-Type": "image/png",
        },
      }),
    );

    expect(response.headers.get("Cache-Control")).toBe("public, max-age=31536000, immutable");
    expect(response.headers.get("X-Content-Type-Options")).toBe("nosniff");
  });

  it("keeps a content policy the response already has", () => {
    const policy = "frame-ancestors 'none'; script-src 'nonce-abc'";
    const response = withSecurityHeaders(
      new Request("https://awbrn.example/"),
      new Response("page", { headers: { "Content-Security-Policy": policy } }),
    );

    expect(response.headers.get("Content-Security-Policy")).toBe(policy);
    expect(response.headers.get("X-Frame-Options")).toBe("DENY");
  });

  it("asks for HTTPS only over HTTPS", () => {
    const response = withSecurityHeaders(
      new Request("http://localhost:5173/"),
      new Response("page"),
    );

    expectSiteHeaders(response.headers);
    expect(response.headers.has("Strict-Transport-Security")).toBe(false);
  });

  it("adds to a response whose headers cannot be changed", () => {
    // What the edge cache and a fetch hand back.
    const frozen = Response.redirect("https://awbrn.example/auth", 302);
    expect(() => frozen.headers.set("X-Test", "1")).toThrow();

    const response = withSecurityHeaders(new Request("https://awbrn.example/"), frozen);

    expectSiteHeaders(response.headers);
    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toBe("https://awbrn.example/auth");
  });

  it("hands a socket's upgrade back untouched", () => {
    const [, server] = Object.values(new WebSocketPair());
    server.accept();
    const upgrade = new Response(null, { status: 101, webSocket: server });

    const response = withSecurityHeaders(
      new Request("https://awbrn.example/api/player/ws"),
      upgrade,
    );

    expect(response).toBe(upgrade);
    server.close();
  });

  it("leaves fullscreen and the clipboard to the site", () => {
    // The game surface goes fullscreen and the lobby copies invite links.
    expect(PERMISSIONS_POLICY).not.toMatch(/fullscreen|clipboard/);
  });
});

describe("the page's content policy", () => {
  const html = () =>
    new Response("<!doctype html>", { headers: { "Content-Type": "text/html; charset=utf-8" } });

  it("reports a page's full policy around its nonce, and still enforces framing", () => {
    const response = withSecurityHeaders(
      new Request("https://awbrn.example/replay"),
      html(),
      "n0nce",
    );

    expect(response.headers.get("Content-Security-Policy")).toBe("frame-ancestors 'none'");
    expect(PAGE_POLICY_HEADER).toBe("Content-Security-Policy-Report-Only");
    const policy = response.headers.get(PAGE_POLICY_HEADER);
    expect(policy).toBe(pageContentSecurityPolicy("https://awbrn.example/replay", "n0nce"));
    expect(directives(policy)).toEqual({
      "default-src": "'self'",
      "script-src": "'self' 'nonce-n0nce' 'wasm-unsafe-eval'",
      "worker-src": "'self'",
      "connect-src": "'self' wss://awbrn.example",
      "img-src": "'self' data: blob:",
      "font-src": "'self'",
      "style-src": "'self' 'unsafe-inline'",
      "object-src": "'none'",
      "base-uri": "'none'",
      "form-action": "'self'",
      "frame-ancestors": "'none'",
      "report-uri": CSP_REPORT_PATH,
    });
  });

  it("never allows eval or inline scripts", () => {
    const policy = pageContentSecurityPolicy("https://awbrn.example/", "n0nce");
    expect(policy).not.toMatch(/'unsafe-eval'|script-src[^;]*'unsafe-inline'/);
  });

  it("lets a page reach the sockets of its own host only", () => {
    expect(
      directives(pageContentSecurityPolicy("http://localhost:5173/", "n"))["connect-src"],
    ).toBe("'self' ws://localhost:5173");
    expect(
      directives(pageContentSecurityPolicy("https://awbrn.example:8443/x", "n"))["connect-src"],
    ).toBe("'self' wss://awbrn.example:8443");
  });

  it("is only sent with a page", () => {
    const json = withSecurityHeaders(
      new Request("https://awbrn.example/api/maps"),
      Response.json({}),
      "n0nce",
    );
    expect(json.headers.has("Content-Security-Policy-Report-Only")).toBe(false);
    expect(json.headers.get("Content-Security-Policy")).toBe(CONTENT_SECURITY_POLICY);

    const unnonced = withSecurityHeaders(new Request("https://awbrn.example/"), html());
    expect(unnonced.headers.has("Content-Security-Policy-Report-Only")).toBe(false);
  });

  it("makes a new nonce of 128 random bits each time", () => {
    const nonces = new Set(Array.from({ length: 50 }, createCspNonce));
    expect(nonces.size).toBe(50);
    for (const nonce of nonces) {
      expect(nonce).toMatch(/^[A-Za-z0-9+/]{22}==$/);
      expect(atob(nonce)).toHaveLength(16);
    }
  });
});

function directives(policy: string | null): Record<string, string> {
  return Object.fromEntries(
    (policy ?? "").split(";").map((directive) => {
      const [name = "", ...values] = directive.trim().split(/\s+/);
      return [name, values.join(" ")];
    }),
  );
}
