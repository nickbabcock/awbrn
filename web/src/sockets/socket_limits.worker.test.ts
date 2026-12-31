import { describe, expect, it, vi } from "vitest";
import {
  admitSocketMessage,
  crossSiteUpgrade,
  NamedBudgets,
  SOCKET_MESSAGE_TOO_BIG,
  SOCKET_TOO_MANY_MESSAGES,
  SocketBudgets,
  TokenBucket,
} from "./socket_limits.ts";

function fakeSocket() {
  return { close: vi.fn() } as unknown as WebSocket & { close: ReturnType<typeof vi.fn> };
}

describe("a budget of messages", () => {
  it("lets a burst through, then as many a second as it fills, up to the burst", () => {
    const bucket = new TokenBucket({ burst: 2, perSecond: 2 }, 0);
    const take = (now: number) => [1, 2, 3].map(() => bucket.take(now));
    expect(take(0)).toEqual([true, true, false]);
    expect(take(500)).toEqual([true, false, false]);
    expect(take(60_000)).toEqual([true, true, false]);
  });

  it("is not filled by a clock that goes back, nor stopped by it", () => {
    const bucket = new TokenBucket({ burst: 1, perSecond: 1 }, 10_000);
    expect([10_000, 0, 1_000].map((now) => bucket.take(now))).toEqual([true, false, true]);
  });

  it("is kept for each name apart, until there are too many names to keep", () => {
    const budgets = new NamedBudgets({ burst: 1, perSecond: 1 }, 2);
    const take = (...names: string[]) => names.map((name) => budgets.take(name, 0));
    expect(take("a", "b", "a", "b")).toEqual([true, true, false, false]);
    expect(take("c", "a")).toEqual([true, true]);
  });
});

describe("a message a host is sent", () => {
  it.each([
    ["text", "x".repeat(11)],
    ["bytes", new ArrayBuffer(11)],
  ])("closes the socket when it is too long, as %s", (_, message) => {
    const ws = fakeSocket();
    const budgets = new SocketBudgets({ burst: 1, perSecond: 1 });
    expect(admitSocketMessage(ws, message, { maxLength: 10, budgets, now: 0 })).toBe(false);
    expect(ws.close).toHaveBeenCalledWith(SOCKET_MESSAGE_TOO_BIG, expect.any(String));
  });

  it("closes only the socket whose own budget is spent", () => {
    const [flooding, quiet] = [fakeSocket(), fakeSocket()];
    const limits = {
      maxLength: 10,
      budgets: new SocketBudgets({ burst: 1, perSecond: 1 }),
      now: 0,
    };
    const admit = (ws: WebSocket) => admitSocketMessage(ws, "x".repeat(10), limits);
    expect([flooding, flooding, quiet].map(admit)).toEqual([true, false, true]);
    expect(flooding.close).toHaveBeenCalledWith(SOCKET_TOO_MANY_MESSAGES, expect.any(String));
    expect(quiet.close).not.toHaveBeenCalled();
  });

  it("is closed with codes the runtime lets a host send", () => {
    for (const code of [SOCKET_MESSAGE_TOO_BIG, SOCKET_TOO_MANY_MESSAGES]) {
      const { 1: server } = new WebSocketPair();
      server.accept();
      expect(() => server.close(code, "test")).not.toThrow();
    }
  });
});

describe("a socket upgrade", () => {
  const SITE = "https://awbrn.example";
  const PREVIEW = "https://preview.awbrn.workers.dev";

  function isRefused(
    origin: string | null,
    {
      sentTo = SITE,
      authUrl = SITE,
      isDev = false,
    }: { sentTo?: string; authUrl?: string; isDev?: boolean } = {},
  ): boolean {
    const headers = new Headers({ Upgrade: "websocket" });
    if (origin !== null) headers.set("Origin", origin);
    const request = new Request(`${sentTo}/api/player/ws`, { headers });
    return crossSiteUpgrade(request, authUrl, isDev)?.status === 403;
  }

  it("is let in from the address it was sent to, or the one auth is served from", () => {
    expect(isRefused(SITE)).toBe(false);
    expect(isRefused(PREVIEW, { sentTo: PREVIEW })).toBe(false);
    expect(isRefused(SITE, { sentTo: PREVIEW })).toBe(false);
    expect(isRefused(SITE, { authUrl: "not a url" })).toBe(false);
  });

  it.each([
    "https://evil.example",
    // The same site to a cookie, but another origin.
    "https://user.awbrn.example",
    "http://awbrn.example",
    "https://awbrn.example:8443",
    "http://localhost.evil.example",
    "null",
    null,
  ])("is refused from %s, in development too", (origin) => {
    expect(isRefused(origin)).toBe(true);
    expect(isRefused(origin, { isDev: true })).toBe(true);
  });

  it.each(["http://localhost:5173", "http://127.0.0.1:4173", "http://[::1]:5173"])(
    "is let in from %s only in development",
    (origin) => {
      expect(isRefused(origin)).toBe(true);
      expect(isRefused(origin, { isDev: true })).toBe(false);
    },
  );
});
