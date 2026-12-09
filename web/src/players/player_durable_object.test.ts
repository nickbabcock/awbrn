import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SOCKET_STALE } from "#/build_id.ts";
import { startDurableObjectBeforeTests } from "../../test/durable_objects.ts";
import { makeSignature } from "better-auth/crypto";
import { getAuth } from "#/auth/auth.server.ts";
import { SOCKET_MESSAGE_TOO_BIG, SOCKET_TOO_MANY_MESSAGES } from "#/sockets/socket_limits.ts";
import { PLAYER_SOCKET_SUPERSEDED } from "./player_protocol.ts";
import { getPlayerStubFrom } from "./player_service.ts";
import { MAX_PUSH_SUBSCRIPTIONS, type PlayerDurableObject } from "./player_durable_object.ts";

/**
 * A player object nobody else's test has touched.
 *
 * The objects are named after a player, so a fresh name is a fresh object and
 * there is no state to tear down between these.
 */
function freshPlayer(): DurableObjectStub<PlayerDurableObject> {
  return getPlayerStubFrom(env.PLAYERS, `test-${crypto.randomUUID()}`);
}

const subscription = {
  endpoint: "https://fcm.googleapis.com/fcm/send/abc",
  // A real P-256 point, because the delivery path derives a key from it.
  p256dh: "BEl62iUYgUivxIkv69yViEuiBIa-Ib9-SkvMeAtA3LFgDzkrxZJjSgSnfckjBJuBkr3qBUYIHBQFLXYp5Nksh8U",
  auth: "tBHItJI5svbpez7KI4CCXg",
  label: null,
};

startDurableObjectBeforeTests(env.PLAYERS);

describe("PlayerDurableObject", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it("keeps a browser's subscription and gives it up again", async () => {
    const player = freshPlayer();

    expect(await player.hasPushSubscription()).toBe(false);
    await player.addPushSubscription(subscription);
    expect(await player.hasPushSubscription()).toBe(true);

    // Subscribing twice is the same browser with rotated keys, not a second.
    await player.addPushSubscription({ ...subscription, auth: "AAHItJI5svbpez7KI4CCXg" });
    expect(await player.hasPushSubscription()).toBe(true);

    await player.removePushSubscription(subscription.endpoint);
    expect(await player.hasPushSubscription()).toBe(false);
  });

  it("collects the turns of a player with nothing open and sets one alarm", async () => {
    const player = freshPlayer();
    await player.addPushSubscription(subscription);

    await player.notify({
      type: "turnStarted",
      matchId: "m1",
      matchName: "Sand Island",
      deadlineAt: Date.now() + 86_400_000,
    });
    await player.notify({
      type: "turnStarted",
      matchId: "m2",
      matchName: "Duo Falls",
      deadlineAt: null,
    });

    await runInDurableObject(player, async (_instance, state) => {
      const pending = state.storage.sql
        .exec("SELECT matchId FROM pending_turns ORDER BY matchId")
        .toArray();
      expect(pending.map((row) => row.matchId)).toEqual(["m1", "m2"]);
      // Both turns join one alarm, which is what makes them one notification.
      expect(await state.storage.getAlarm()).not.toBeNull();
    });
  });

  it("counts a match that moves twice before the alarm only once", async () => {
    const player = freshPlayer();
    await player.addPushSubscription(subscription);

    await player.notify({
      type: "turnStarted",
      matchId: "m1",
      matchName: "Sand Island",
      deadlineAt: null,
    });
    await player.notify({
      type: "turnStarted",
      matchId: "m1",
      matchName: "Sand Island renamed",
      deadlineAt: null,
    });

    await runInDurableObject(player, async (_instance, state) => {
      const pending = state.storage.sql.exec("SELECT matchName FROM pending_turns").toArray();
      expect(pending).toHaveLength(1);
      expect(pending[0]!.matchName).toBe("Sand Island renamed");
    });
  });

  it("never collects a turn that merely ended", async () => {
    const player = freshPlayer();
    await player.addPushSubscription(subscription);

    await player.notify({ type: "turnEnded", matchId: "m1" });

    await runInDurableObject(player, async (_instance, state) => {
      expect(state.storage.sql.exec("SELECT matchId FROM pending_turns").toArray()).toHaveLength(0);
      expect(await state.storage.getAlarm()).toBeNull();
    });
  });

  it("collects nothing at all for a player no notification could reach", async () => {
    // No browser has asked for notifications, so there is nothing to collect
    // for and no reason to wake this object ten seconds later to find out.
    const player = freshPlayer();
    await player.notify({
      type: "turnStarted",
      matchId: "m1",
      matchName: "Sand Island",
      deadlineAt: null,
    });

    await runInDurableObject(player, async (_instance, state) => {
      expect(state.storage.sql.exec("SELECT matchId FROM pending_turns").toArray()).toHaveLength(0);
      expect(await state.storage.getAlarm()).toBeNull();
    });
  });

  it("drops what it collected when the browser gives up in the meantime", async () => {
    const player = freshPlayer();
    await player.addPushSubscription(subscription);
    await player.notify({
      type: "turnStarted",
      matchId: "m1",
      matchName: "Sand Island",
      deadlineAt: null,
    });
    // The player turns notifications off before the alarm gets to send.
    await player.removePushSubscription(subscription.endpoint);

    await runInDurableObject(player, async (instance, state) => {
      await instance.alarm!();
      // Holding it would announce a turn long since played the first time a
      // browser subscribed again.
      expect(state.storage.sql.exec("SELECT matchId FROM pending_turns").toArray()).toHaveLength(0);
    });
  });

  it("forgets a subscription the push service says the browser dropped", async () => {
    const player = freshPlayer();
    await player.addPushSubscription(subscription);
    await player.notify({
      type: "turnStarted",
      matchId: "m1",
      matchName: "Sand Island",
      deadlineAt: null,
    });

    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(new Response(null, { status: 410 }));

    await runInDurableObject(player, async (instance) => {
      await instance.alarm!();
    });

    expect(fetchSpy).toHaveBeenCalledOnce();
    expect(await player.hasPushSubscription()).toBe(false);
  });

  it("keeps a turn that arrives while a notification is being sent", async () => {
    const player = freshPlayer();
    await player.addPushSubscription(subscription);
    await player.notify({
      type: "turnStarted",
      matchId: "m1",
      matchName: "Sand Island",
      deadlineAt: null,
    });

    await runInDurableObject(player, async (instance, state) => {
      vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
        // A second match moves while the first notification is in flight. Its
        // turn must survive the cleanup of the batch it arrived behind, or
        // nothing is left to announce it and the player never hears.
        await instance.notify({
          type: "turnStarted",
          matchId: "m2",
          matchName: "Duo Falls",
          deadlineAt: null,
        });
        return new Response(null, { status: 201 });
      });

      await instance.alarm!();

      const rows = state.storage.sql.exec("SELECT matchId FROM pending_turns").toArray();
      expect(rows.map((row) => row.matchId)).toEqual(["m2"]);
    });
  });

  it("holds the turns and tries again when a push service is merely unwell", async () => {
    const player = freshPlayer();
    await player.addPushSubscription(subscription);
    await player.notify({
      type: "turnStarted",
      matchId: "m1",
      matchName: "Sand Island",
      deadlineAt: null,
    });

    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(null, { status: 503 }));

    await runInDurableObject(player, async (instance, state) => {
      await instance.alarm!();
      // The turn is still owed to the player, so it stays with a later alarm.
      expect(state.storage.sql.exec("SELECT matchId FROM pending_turns").toArray()).toHaveLength(1);
      expect(await state.storage.getAlarm()).not.toBeNull();
    });
    // A service having a bad minute does not cost the browser its place.
    expect(await player.hasPushSubscription()).toBe(true);
  });

  it("keeps only the newest browsers past the cap", async () => {
    const player = freshPlayer();
    const endpoints = Array.from(
      { length: MAX_PUSH_SUBSCRIPTIONS + 2 },
      (_, index) => `https://fcm.googleapis.com/fcm/send/browser-${index}`,
    );
    for (const endpoint of endpoints) {
      await player.addPushSubscription({ ...subscription, endpoint });
    }

    await runInDurableObject(player, async (_instance, state) => {
      const rows = state.storage.sql
        .exec("SELECT endpoint FROM push_subscriptions ORDER BY rowid")
        .toArray()
        .map((row) => row.endpoint);
      // All made within the same second, so it is the order they came in that
      // decides which two give way.
      expect(rows).toEqual(endpoints.slice(2));
    });
  });

  it("counts a browser that subscribes again as new against the cap", async () => {
    const player = freshPlayer();
    const endpoints = Array.from(
      { length: MAX_PUSH_SUBSCRIPTIONS },
      (_, index) => `https://fcm.googleapis.com/fcm/send/browser-${index}`,
    );
    for (const endpoint of endpoints) {
      await player.addPushSubscription({ ...subscription, endpoint });
    }
    // Each a minute older than the next, oldest first.
    await runInDurableObject(player, async (_instance, state) => {
      for (const [index, endpoint] of endpoints.entries()) {
        state.storage.sql.exec(
          "UPDATE push_subscriptions SET createdAt = ? WHERE endpoint = ?",
          1_000_000 + index * 60,
          endpoint,
        );
      }
    });

    // The oldest is in use again, so the next one in pushes out the one after.
    await player.addPushSubscription({ ...subscription, endpoint: endpoints[0]! });
    await player.addPushSubscription({
      ...subscription,
      endpoint: "https://fcm.googleapis.com/fcm/send/browser-new",
    });

    await runInDurableObject(player, async (_instance, state) => {
      const rows = state.storage.sql
        .exec("SELECT endpoint FROM push_subscriptions")
        .toArray()
        .map((row) => row.endpoint);
      expect(rows).toContain(endpoints[0]);
      expect(rows).not.toContain(endpoints[1]);
      expect(rows).toHaveLength(MAX_PUSH_SUBSCRIPTIONS);
    });
  });

  it("sends to no more browsers than the cap, even ones stored before it", async () => {
    const player = freshPlayer();
    await player.addPushSubscription(subscription);
    await runInDurableObject(player, async (_instance, state) => {
      for (let index = 0; index < MAX_PUSH_SUBSCRIPTIONS + 5; index += 1) {
        state.storage.sql.exec(
          "INSERT INTO push_subscriptions (endpoint, p256dh, auth, createdAt, failureCount) VALUES (?, ?, ?, ?, 0)",
          `https://fcm.googleapis.com/fcm/send/old-${index}`,
          subscription.p256dh,
          subscription.auth,
          index,
        );
      }
    });
    await player.notify({
      type: "turnStarted",
      matchId: "m1",
      matchName: "Sand Island",
      deadlineAt: null,
    });

    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(new Response(null, { status: 201 }));
    await runInDurableObject(player, async (instance) => {
      await instance.alarm!();
    });

    expect(fetchSpy).toHaveBeenCalledTimes(MAX_PUSH_SUBSCRIPTIONS);
    // The newest is the one subscribed through the site, and it is kept.
    expect(fetchSpy.mock.calls.map(([url]) => String(url))).toContain(subscription.endpoint);
  });

  it("drops a subscription stored for a host that is not a push service, sending nothing", async () => {
    const player = freshPlayer();
    await player.addPushSubscription(subscription);
    // A row from before endpoints were checked, pointing anywhere at all.
    await runInDurableObject(player, async (_instance, state) => {
      state.storage.sql.exec(
        "UPDATE push_subscriptions SET endpoint = ?",
        "https://victim.example/hook",
      );
    });
    await player.notify({
      type: "turnStarted",
      matchId: "m1",
      matchName: "Sand Island",
      deadlineAt: null,
    });

    const fetchSpy = vi.spyOn(globalThis, "fetch");
    await runInDurableObject(player, async (instance) => {
      await instance.alarm!();
    });

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(await player.hasPushSubscription()).toBe(false);
  });

  it("sends a turn in a match with a very long name", async () => {
    const player = freshPlayer();
    await player.addPushSubscription(subscription);
    await player.notify({
      type: "turnStarted",
      matchId: "m1",
      matchName: "x".repeat(20_000),
      deadlineAt: null,
    });

    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(new Response(null, { status: 201 }));
    await runInDurableObject(player, async (instance, state) => {
      await instance.alarm!();
      expect(state.storage.sql.exec("SELECT matchId FROM pending_turns").toArray()).toHaveLength(0);
    });

    expect(fetchSpy).toHaveBeenCalledOnce();
  });

  it("keeps the browsers when the site itself cannot build a notification", async () => {
    const player = freshPlayer();
    await player.addPushSubscription(subscription);
    await player.notify({
      type: "turnStarted",
      matchId: "m1",
      matchName: "Sand Island",
      deadlineAt: null,
    });

    vi.spyOn(console, "error").mockImplementation(() => {});
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    await runInDurableObject(player, async (instance, state) => {
      // A failure in this site's own crypto, which is no fault of the browser's.
      vi.spyOn(crypto.subtle, "generateKey").mockRejectedValue(new Error("no keys today"));

      await instance.alarm!();
      // Retrying would build the same message and fail the same way, holding
      // later turns behind it, so the batch is given up.
      expect(state.storage.sql.exec("SELECT matchId FROM pending_turns").toArray()).toHaveLength(0);

      // However often it happens, the browser is not what failed.
      for (let turn = 2; turn <= 6; turn += 1) {
        await instance.notify({
          type: "turnStarted",
          matchId: `m${turn}`,
          matchName: "Sand Island",
          deadlineAt: null,
        });
        await instance.alarm!();
      }
      const rows = state.storage.sql.exec("SELECT failureCount FROM push_subscriptions").toArray();
      expect(rows).toEqual([{ failureCount: 0 }]);
    });
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

describe("a page of another build than the site's", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  /** Open a socket on `instance` as a host of `build` would, and hand it back. */
  function open(instance: PlayerDurableObject, build: string): WebSocket {
    const before = new Set(instance["ctx"].getWebSockets());
    instance["buildId"] = build;
    instance["handleWebSocketUpgrade"](new Request(`https://awbrn.test/ws?build=${build}`));
    return instance["ctx"].getWebSockets().find((ws) => !before.has(ws))!;
  }

  function closeAll(instance: PlayerDurableObject): void {
    for (const ws of instance["ctx"].getWebSockets()) ws.close(1000, "the test is over");
  }

  it("is told to reload, and sent nothing", async () => {
    await runInDurableObject(freshPlayer(), async (instance) => {
      try {
        instance["buildId"] = "build-2";
        const close = vi.spyOn(WebSocket.prototype, "close");
        const send = vi.spyOn(WebSocket.prototype, "send");
        // A tab left open across a deploy, and a dev page: accepted, so
        // the page can read why it is closed. One from before builds were
        // named reads no close code, and is refused outright.
        for (const [query, status] of [
          ["?build=build-1", 101],
          ["?build=dev", 101],
          ["", 426],
        ] as const) {
          const response = instance["handleWebSocketUpgrade"](
            new Request(`https://awbrn.test/ws${query}`),
          );
          expect(response.status, query).toBe(status);
        }
        expect(close.mock.calls).toEqual([
          [SOCKET_STALE, expect.any(String)],
          [SOCKET_STALE, expect.any(String)],
        ]);
        expect(send).not.toHaveBeenCalled();
        expect(instance["ctx"].getWebSockets()).toEqual([]);
      } finally {
        closeAll(instance);
      }
    });
  });

  it("is told to reload when the host wakes on a new build, unless it is of that build", async () => {
    await runInDurableObject(freshPlayer(), async (instance) => {
      try {
        // Kept open while the host slept through a deploy, one from before
        // sockets kept their build, and one of the new build.
        const old = open(instance, "build-1");
        const unnamed = open(instance, "build-1");
        unnamed.serializeAttachment({ visible: true });
        const current = open(instance, "build-2");

        const close = vi.spyOn(WebSocket.prototype, "close");
        instance["closeStaleSockets"]();
        expect(close.mock.calls).toEqual([
          [SOCKET_STALE, expect.any(String)],
          [SOCKET_STALE, expect.any(String)],
        ]);
        const closed = close.mock.contexts;
        expect([old, unnamed, current].map((ws) => closed.includes(ws))).toEqual([
          true,
          true,
          false,
        ]);

        // It is asked on waking, before any socket is answered.
        const sweep = vi.spyOn(Object.getPrototypeOf(instance), "closeStaleSockets");
        const Host = instance.constructor as new (...args: unknown[]) => unknown;
        new Host(instance["ctx"], env);
        expect(sweep).toHaveBeenCalledOnce();
      } finally {
        closeAll(instance);
      }
    });
  });

  it("is neither a tab in view nor told of a turn once the host wakes on a new build", async () => {
    await runInDurableObject(freshPlayer(), async (instance) => {
      try {
        // In view when the host slept, and still listed after the sweep.
        open(instance, "build-1");
        instance["buildId"] = "build-2";
        const send = vi.spyOn(WebSocket.prototype, "send");
        expect(instance["hasVisibleTab"]()).toBe(false);
        instance["broadcast"]({ type: "turnEnded", matchId: "m1" });
        expect(send).not.toHaveBeenCalled();

        const current = open(instance, "build-2");
        send.mockClear();
        expect(instance["hasVisibleTab"]()).toBe(true);
        instance["broadcast"]({ type: "turnEnded", matchId: "m1" });
        expect(send.mock.contexts).toEqual([current]);
      } finally {
        closeAll(instance);
      }
    });
  });

  it("is told to reload, not heard, when it speaks to a host of a new build", async () => {
    await runInDurableObject(freshPlayer(), async (instance) => {
      try {
        const ws = open(instance, "build-1");
        instance["buildId"] = "build-2";
        const close = vi.spyOn(WebSocket.prototype, "close");

        await instance.webSocketMessage(ws, JSON.stringify({ type: "visibility", visible: false }));
        expect(close).toHaveBeenCalledWith(SOCKET_STALE, expect.any(String));
        // Its tab is not taken to be out of sight.
        expect(ws.deserializeAttachment()).toEqual({
          visible: true,
          buildId: "build-1",
          openedAt: expect.any(Number),
        });
      } finally {
        closeAll(instance);
      }
    });
  });

  it("is answered on the same build, or by a dev host, and keeps its build as it speaks", async () => {
    await runInDurableObject(freshPlayer(), async (instance) => {
      try {
        const close = vi.spyOn(WebSocket.prototype, "close");
        const send = vi.spyOn(WebSocket.prototype, "send");
        for (const [build, query] of [
          ["build-2", "?build=build-2"],
          ["dev", "?build=build-1"],
          ["dev", ""],
        ] as const) {
          instance["buildId"] = build;
          instance["handleWebSocketUpgrade"](new Request(`https://awbrn.test/ws${query}`));
        }
        expect(send.mock.calls).toEqual(Array(3).fill([JSON.stringify({ type: "ready" })]));

        const ws = open(instance, "build-2");
        for (const visible of [false, true]) {
          await instance.webSocketMessage(ws, JSON.stringify({ type: "visibility", visible }));
          expect(ws.deserializeAttachment()).toEqual({
            visible,
            buildId: "build-2",
            openedAt: expect.any(Number),
          });
        }
        expect(close).not.toHaveBeenCalled();
      } finally {
        closeAll(instance);
      }
    });
  });
});

/** A user, signed in, as the session cookie a browser would send. */
async function signedIn(): Promise<{ userId: string; cookie: string }> {
  const auth = await getAuth().$context;
  const user = await auth.internalAdapter.createUser(
    { email: `player-socket-${crypto.randomUUID()}@example.com`, name: "Socket" },
    { method: "test" },
  );
  const { token } = await auth.internalAdapter.createSession(user.id);
  const signed = `${token}.${await makeSignature(token, auth.secret)}`;
  return { userId: user.id, cookie: `${auth.authCookies.sessionToken.name}=${signed}` };
}

/** A socket the object answers on, which keeps what it is attached, as a hibernating one does. */
function heldSocket(attachment: unknown = { visible: true, buildId: "dev", openedAt: 1 }) {
  const close = vi.fn();
  const ws = {
    close,
    send: vi.fn(),
    deserializeAttachment: () => attachment,
    serializeAttachment: (value: unknown) => {
      attachment = structuredClone(value);
    },
  };
  return { ws: ws as unknown as WebSocket, close, attachment: () => attachment };
}

describe("a player's sockets", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it("closes the oldest beyond sixteen as a tab opens another", async () => {
    const { userId, cookie } = await signedIn();
    const player: DurableObjectStub<PlayerDurableObject> = getPlayerStubFrom(env.PLAYERS, userId);
    await runInDurableObject(player, async (instance, state) => {
      try {
        vi.spyOn(env.WS_UPGRADE_RATE_LIMITER, "limit").mockResolvedValue({ success: true });
        let now = 1_000;
        vi.spyOn(Date, "now").mockImplementation(() => (now += 1));
        const close = vi.spyOn(WebSocket.prototype, "close");
        const open = async () => {
          const before = new Set(state.getWebSockets());
          const response = await instance.fetch(
            new Request("https://awbrn.test/api/player/ws", {
              headers: { Upgrade: "websocket", Cookie: cookie },
            }),
          );
          expect(response.status).toBe(101);
          return state.getWebSockets().find((ws) => !before.has(ws))!;
        };
        const tabs: WebSocket[] = [];
        for (let n = 0; n < 16; n += 1) tabs.push(await open());
        expect(close).not.toHaveBeenCalled();

        const newest = await open();
        expect(close.mock.calls).toEqual([[4008, expect.any(String)]]);
        expect(close.mock.contexts).toEqual([tabs[0]]);
        expect(close.mock.contexts).not.toContain(newest);
      } finally {
        vi.restoreAllMocks();
        for (const ws of state.getWebSockets()) ws.close(1000, "the test is over");
      }
    });
  });

  it("closes the oldest by when they opened, not by where they are listed", async () => {
    await runInDurableObject(freshPlayer(), async (instance, state) => {
      const sockets = [9, 3, 12, 1, 5, 7, 2, 4, 6, 8, 10, 11, 13, 14, 15, 16, 17, 18].map(
        (openedAt) => ({ openedAt, ...heldSocket({ visible: true, openedAt }) }),
      );
      // One from before sockets kept when they opened, which reads as oldest.
      const unnamed = heldSocket({ visible: true });
      const newest = heldSocket({ visible: true, openedAt: 99 });
      const all = [...sockets, unnamed, newest];
      vi.spyOn(state, "getWebSockets").mockReturnValue(all.map(({ ws }) => ws));

      instance["closeExcessSockets"](newest.ws);

      // Twenty open: the newest and the fifteen before it stay.
      expect(unnamed.close).toHaveBeenCalledWith(4008, expect.any(String));
      const closed = sockets.filter(({ close }) => close.mock.calls.length > 0);
      expect(closed.map(({ openedAt }) => openedAt).sort((a, b) => a - b)).toEqual([1, 2, 3]);
      expect(newest.close).not.toHaveBeenCalled();
    });
  });

  it("closes tabs out of view before the one the player is reading, however new", async () => {
    await runInDurableObject(freshPlayer(), async (instance, state) => {
      // The oldest is in view; the rest are hidden.
      const read = heldSocket({ visible: true, openedAt: 1 });
      const hidden = Array.from({ length: 16 }, (_, n) =>
        heldSocket({ visible: false, openedAt: n + 2 }),
      );
      const newest = heldSocket({ visible: true, openedAt: 99 });
      vi.spyOn(state, "getWebSockets").mockReturnValue(
        [read, ...hidden, newest].map(({ ws }) => ws),
      );

      instance["closeExcessSockets"](newest.ws);

      expect(read.close).not.toHaveBeenCalled();
      // Eighteen open: the two oldest hidden ones go.
      expect(hidden.map(({ close }) => close.mock.calls.length > 0)).toEqual(
        hidden.map((_, n) => n < 2),
      );
      expect(hidden[0]!.close).toHaveBeenCalledWith(PLAYER_SOCKET_SUPERSEDED, expect.any(String));
    });
  });

  it("closes a socket that sends a message longer than a tab ever says, without reading it", async () => {
    await runInDurableObject(freshPlayer(), async (instance) => {
      const tab = heldSocket({ visible: true, buildId: "dev", openedAt: 5 });
      const long = JSON.stringify({ type: "visibility", visible: false, pad: "x".repeat(1024) });
      await instance.webSocketMessage(tab.ws, long);
      expect(tab.close).toHaveBeenCalledWith(SOCKET_MESSAGE_TOO_BIG, expect.any(String));
      expect(tab.attachment()).toEqual({ visible: true, buildId: "dev", openedAt: 5 });

      // The same report, short, is heard, and the socket keeps when it opened.
      await instance.webSocketMessage(
        tab.ws,
        JSON.stringify({ type: "visibility", visible: false }),
      );
      expect(tab.attachment()).toEqual({ visible: false, buildId: "dev", openedAt: 5 });
    });
  });

  it("closes a socket that keeps reporting past twenty at once", async () => {
    await runInDurableObject(freshPlayer(), async (instance) => {
      vi.spyOn(Date, "now").mockReturnValue(1_000_000);
      const tab = heldSocket();
      const report = (visible: boolean) =>
        instance.webSocketMessage(tab.ws, JSON.stringify({ type: "visibility", visible }));
      for (let n = 0; n < 20; n += 1) await report(n % 2 === 0);
      expect(tab.close).not.toHaveBeenCalled();
      expect(tab.attachment()).toMatchObject({ visible: false });

      await report(true);
      expect(tab.close).toHaveBeenCalledWith(SOCKET_TOO_MANY_MESSAGES, expect.any(String));
      // Not heard: the tab is still out of view as far as the object knows.
      expect(tab.attachment()).toMatchObject({ visible: false });
    });
  });
});
