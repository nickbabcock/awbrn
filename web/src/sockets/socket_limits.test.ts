import { describe, expect, it, vi } from "vitest";
import {
  admitSocketMessage,
  crossSiteUpgrade,
  isSiteOrigin,
  SOCKET_MESSAGE_TOO_BIG,
  SOCKET_TOO_MANY_MESSAGES,
  NamedBudgets,
  SocketBudgets,
  TokenBucket,
} from "./socket_limits.ts";

function fakeSocket() {
  return { close: vi.fn() } as unknown as WebSocket & { close: ReturnType<typeof vi.fn> };
}

describe("a budget of messages", () => {
  it("lets a burst through at once, then as many a second as it fills", () => {
    const bucket = new TokenBucket({ burst: 3, perSecond: 2 }, 0);
    expect([1, 2, 3, 4].map(() => bucket.take(0))).toEqual([true, true, true, false]);
    // Half a second fills one.
    expect(bucket.take(500)).toBe(true);
    expect(bucket.take(500)).toBe(false);
    // A long quiet spell fills it to the burst, and no further.
    expect([1, 2, 3, 4].map(() => bucket.take(60_000))).toEqual([true, true, true, false]);
  });

  it("is not filled by a clock that goes back", () => {
    const bucket = new TokenBucket({ burst: 1, perSecond: 1 }, 10_000);
    expect(bucket.take(10_000)).toBe(true);
    expect(bucket.take(0)).toBe(false);
    // Time is counted on from where the clock went back to, not owed.
    expect(bucket.take(1_000)).toBe(true);
  });

  it("is kept for each socket apart", () => {
    const budgets = new SocketBudgets({ burst: 2, perSecond: 1 });
    const [a, b] = [fakeSocket(), fakeSocket()];
    expect([budgets.take(a, 0), budgets.take(a, 0), budgets.take(a, 0)]).toEqual([
      true,
      true,
      false,
    ]);
    expect(budgets.take(b, 0)).toBe(true);
  });
});

describe("a budget for each name", () => {
  it("is kept for each name apart", () => {
    const budgets = new NamedBudgets({ burst: 2, perSecond: 1 });
    expect(["a", "a", "a", "b"].map((name) => budgets.take(name, 0))).toEqual([
      true,
      true,
      false,
      true,
    ]);
  });

  it("starts everyone over, full, rather than keeping more names than it holds", () => {
    const budgets = new NamedBudgets({ burst: 1, perSecond: 1 }, 2);
    expect([budgets.take("a", 0), budgets.take("b", 0)]).toEqual([true, true]);
    expect([budgets.take("a", 0), budgets.take("b", 0)]).toEqual([false, false]);
    // A third name is one too many: every budget is dropped.
    expect(budgets.take("c", 0)).toBe(true);
    expect(budgets.take("a", 0)).toBe(true);
  });
});

describe("a message a host is sent", () => {
  it("is read when it is short enough and within the socket's budget", () => {
    const ws = fakeSocket();
    const budgets = new SocketBudgets({ burst: 1, perSecond: 1 });
    expect(admitSocketMessage(ws, "x".repeat(10), { maxLength: 10, budgets, now: 0 })).toBe(true);
    expect(ws.close).not.toHaveBeenCalled();
  });

  it("closes the socket as too big when it is longer than the host reads, as text or bytes", () => {
    for (const message of ["x".repeat(11), new ArrayBuffer(11)]) {
      const ws = fakeSocket();
      const budgets = new SocketBudgets({ burst: 1, perSecond: 1 });
      expect(admitSocketMessage(ws, message, { maxLength: 10, budgets, now: 0 })).toBe(false);
      expect(ws.close).toHaveBeenCalledWith(SOCKET_MESSAGE_TOO_BIG, expect.any(String));
    }
  });

  it("closes the socket as sending too many once its budget is spent", () => {
    const ws = fakeSocket();
    const budgets = new SocketBudgets({ burst: 2, perSecond: 1 });
    const limits = { maxLength: 10, budgets, now: 0 };
    expect([1, 2].map(() => admitSocketMessage(ws, "{}", limits))).toEqual([true, true]);
    expect(ws.close).not.toHaveBeenCalled();
    expect(admitSocketMessage(ws, "{}", limits)).toBe(false);
    expect(ws.close).toHaveBeenCalledWith(SOCKET_TOO_MANY_MESSAGES, expect.any(String));
  });

  it("is closed with codes the runtime lets a host send", () => {
    for (const code of [SOCKET_MESSAGE_TOO_BIG, SOCKET_TOO_MANY_MESSAGES]) {
      const { 1: server } = new WebSocketPair();
      server.accept();
      expect(() => server.close(code, "test")).not.toThrow();
    }
  });
});

describe("where a socket upgrade comes from", () => {
  const SITE = "https://awbrn.example";

  function upgrade(origin: string | null, url = `${SITE}/api/player/ws`): Request {
    const headers = new Headers({ Upgrade: "websocket" });
    if (origin !== null) headers.set("Origin", origin);
    return new Request(url, { headers });
  }

  it("is let in from the site's own pages", () => {
    expect(isSiteOrigin(upgrade(SITE), SITE, false)).toBe(true);
    // Sent to another name of the same worker than the one auth is served from.
    const preview = "https://preview.awbrn.workers.dev";
    expect(isSiteOrigin(upgrade(preview, `${preview}/api/player/ws`), SITE, false)).toBe(true);
    // Sent through a name the auth URL does not, from a page of the auth URL.
    expect(isSiteOrigin(upgrade(SITE, `${preview}/api/player/ws`), `${SITE}/`, false)).toBe(true);
  });

  it("is refused from any other page, or from no page at all", () => {
    for (const origin of [
      "https://evil.example",
      // The same site to a cookie, but another origin.
      "https://user.awbrn.example",
      "http://awbrn.example",
      "https://awbrn.example:8443",
      "null",
      null,
    ]) {
      expect(isSiteOrigin(upgrade(origin), SITE, false), String(origin)).toBe(false);
      expect(crossSiteUpgrade(upgrade(origin), SITE, false)?.status, String(origin)).toBe(403);
    }
    expect(crossSiteUpgrade(upgrade(SITE), SITE, false)).toBeNull();
  });

  it("takes a page served from this machine only on a dev server", () => {
    for (const origin of ["http://localhost:5173", "http://127.0.0.1:4173", "http://[::1]:5173"]) {
      expect(isSiteOrigin(upgrade(origin), SITE, true), origin).toBe(true);
      expect(isSiteOrigin(upgrade(origin), SITE, false), origin).toBe(false);
    }
    for (const origin of ["https://evil.example", "http://localhost.evil.example", "null"]) {
      expect(isSiteOrigin(upgrade(origin), SITE, true), origin).toBe(false);
    }
  });

  it("is still checked against the address it was sent to with no auth URL, or a broken one", () => {
    expect(isSiteOrigin(upgrade(SITE), undefined, false)).toBe(true);
    expect(isSiteOrigin(upgrade(SITE), "not a url", false)).toBe(true);
    expect(isSiteOrigin(upgrade("https://evil.example"), "not a url", false)).toBe(false);
  });
});
