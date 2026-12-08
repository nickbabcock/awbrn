import { afterEach, describe, expect, it, vi } from "vitest";

const { unsubscribePushFn } = vi.hoisted(() => ({ unsubscribePushFn: vi.fn() }));
vi.mock("./players.functions.ts", () => ({ subscribePushFn: vi.fn(), unsubscribePushFn }));

const { releasePushOnSignOut } = await import("./push_subscription.ts");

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

  it("does nothing for a browser with no subscription", async () => {
    stubBrowser(null);

    await releasePushOnSignOut();

    expect(unsubscribePushFn).not.toHaveBeenCalled();
  });
});
