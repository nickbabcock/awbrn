import { afterEach, describe, expect, it, vi } from "vitest";

const { subscribePushFn, unsubscribePushFn } = vi.hoisted(() => ({
  subscribePushFn: vi.fn(),
  unsubscribePushFn: vi.fn(),
}));
vi.mock("./players.functions.ts", () => ({ subscribePushFn, unsubscribePushFn }));

const { enablePush, releasePushOnSignOut } = await import("./push_subscription.ts");

/** A browser holding a push subscription, as far as the page can see one. */
function stubBrowser(
  subscription: { endpoint: string; unsubscribe: () => Promise<boolean> } | null,
) {
  vi.stubGlobal("window", { PushManager: class {}, Notification: class {} });
  vi.stubGlobal("navigator", {
    serviceWorker: {
      getRegistration: async () => ({
        pushManager: { getSubscription: async () => subscription },
      }),
    },
  });
}

describe("releasePushOnSignOut", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    unsubscribePushFn.mockReset();
  });

  it("tells the site to forget this browser, then drops the subscription", async () => {
    const order: string[] = [];
    unsubscribePushFn.mockImplementation(async () => {
      order.push("site");
      return { subscribed: false };
    });
    stubBrowser({
      endpoint: "https://fcm.googleapis.com/fcm/send/abc",
      unsubscribe: async () => {
        order.push("browser");
        return true;
      },
    });

    await releasePushOnSignOut();

    expect(unsubscribePushFn).toHaveBeenCalledWith({
      data: { endpoint: "https://fcm.googleapis.com/fcm/send/abc" },
    });
    // The site first, while the session that owns the row still exists.
    expect(order).toEqual(["site", "browser"]);
  });

  it("drops the subscription even when the site cannot be told, and never throws", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    unsubscribePushFn.mockRejectedValue(new Error("offline"));
    const unsubscribe = vi.fn(async () => true);
    stubBrowser({ endpoint: "https://fcm.googleapis.com/fcm/send/abc", unsubscribe });

    await expect(releasePushOnSignOut()).resolves.toBeUndefined();
    expect(unsubscribe).toHaveBeenCalledOnce();
  });

  it("does not wait long for a site that will not answer", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    unsubscribePushFn.mockReturnValue(new Promise(() => {}));
    const unsubscribe = vi.fn(async () => true);
    stubBrowser({ endpoint: "https://fcm.googleapis.com/fcm/send/abc", unsubscribe });

    await releasePushOnSignOut({ siteTimeoutMs: 10 });

    expect(unsubscribe).toHaveBeenCalledOnce();
  });

  it("does nothing for a browser with no subscription", async () => {
    stubBrowser(null);

    await releasePushOnSignOut();

    expect(unsubscribePushFn).not.toHaveBeenCalled();
  });
});

describe("enablePush", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    subscribePushFn.mockReset();
  });

  it("drops the browser's new subscription when the site refuses it", async () => {
    const unsubscribe = vi.fn(async () => true);
    const subscription = {
      endpoint: "https://push.unknown.example/abc",
      getKey: () => new Uint8Array(16).buffer,
      unsubscribe,
    };
    vi.stubGlobal("window", { PushManager: class {}, Notification: class {} });
    vi.stubGlobal("Notification", { requestPermission: async () => "granted" });
    vi.stubGlobal("navigator", {
      userAgent: "test",
      serviceWorker: {
        register: async () => ({
          pushManager: {
            getSubscription: async () => null,
            subscribe: async () => subscription,
          },
        }),
      },
    });
    subscribePushFn.mockRejectedValue(new Error("a push endpoint must be on a known push service"));

    await expect(enablePush("BN-xxXsX4H7ZKs7eaM9FolY")).rejects.toThrow(/known push service/);
    // Otherwise the switch, which reads the browser, would show alerts as on.
    expect(unsubscribe).toHaveBeenCalledOnce();
  });
});
