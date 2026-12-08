import { afterEach, describe, expect, it, vi } from "vitest";
import { createStore } from "zustand/vanilla";
import { SOCKET_STALE } from "#/build_id.ts";
import type { SocketState } from "#/sockets/socket_machine.ts";
import { PLAYER_SOCKET_SUPERSEDED } from "./player_protocol.ts";
import {
  playerSocketStop,
  resumeTab,
  retriesAfterClose,
  retrySuperseded,
  showTab,
} from "./player_websocket.ts";

function fakeSocket(state: SocketState<"stale" | "superseded"> = { phase: "connected" }) {
  return {
    send: vi.fn(() => true),
    wake: vi.fn(),
    reconnect: vi.fn(),
    store: createStore(() => state),
  };
}

describe("a tab the player hides or shows", () => {
  it("says so, and a shown one tries a dropped socket now", () => {
    const socket = fakeSocket();
    showTab(socket, false);
    expect(socket.wake).not.toHaveBeenCalled();
    showTab(socket, true);
    expect(socket.wake).toHaveBeenCalledOnce();
    expect(socket.reconnect).not.toHaveBeenCalled();
    expect(socket.send.mock.calls).toEqual([
      [JSON.stringify({ type: "visibility", visible: false })],
      [JSON.stringify({ type: "visibility", visible: true })],
    ]);
  });

  it("takes back a socket it gave up to another tab, once shown", () => {
    const socket = fakeSocket({ phase: "stopped", stop: "superseded" });
    showTab(socket, false);
    expect(socket.reconnect).not.toHaveBeenCalled();
    showTab(socket, true);
    expect(socket.reconnect).toHaveBeenCalledOnce();
  });

  it("takes back a socket it gave up to another tab, once focused", () => {
    const socket = fakeSocket({ phase: "stopped", stop: "superseded" });
    resumeTab(socket);
    expect(socket.reconnect).toHaveBeenCalledOnce();
    expect(socket.wake).not.toHaveBeenCalled();
  });

  it("leaves a socket stopped for a new version stopped", () => {
    const socket = fakeSocket({ phase: "stopped", stop: "stale" });
    showTab(socket, true);
    resumeTab(socket);
    expect(socket.reconnect).not.toHaveBeenCalled();
  });
});

describe("a player's socket that closed", () => {
  it("is tried again after any drop", () => {
    for (const code of [1000, 1006, 1009, 1011, 4029]) {
      expect(retriesAfterClose(code), String(code)).toBe(true);
      expect(playerSocketStop(code), String(code)).toBeNull();
    }
  });

  it("waits to be looked at or focused when the player opened too many others", () => {
    // Tabs past the limit would otherwise take turns closing each other.
    expect(retriesAfterClose(PLAYER_SOCKET_SUPERSEDED)).toBe(false);
    expect(playerSocketStop(PLAYER_SOCKET_SUPERSEDED)).toBe("superseded");
  });

  it("stops for a new version", () => {
    expect(playerSocketStop(SOCKET_STALE)).toBe("stale");
  });
});

describe("a tab closed for another of the player's", () => {
  const inView = () => true;
  const outOfView = () => false;
  const noJitter = () => 0;

  afterEach(() => {
    vi.useRealTimers();
  });

  it("tries again after a minute while in view, in case it is never looked away from", () => {
    vi.useFakeTimers();
    const socket = fakeSocket();
    const stop = retrySuperseded(socket, inView, noJitter);
    socket.store.setState({ phase: "stopped", stop: "superseded" }, true);
    vi.advanceTimersByTime(59_999);
    expect(socket.reconnect).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(socket.reconnect).toHaveBeenCalledOnce();
    stop();
  });

  it("waits to be looked at while out of view", () => {
    vi.useFakeTimers();
    const socket = fakeSocket();
    const stop = retrySuperseded(socket, outOfView, noJitter);
    socket.store.setState({ phase: "stopped", stop: "superseded" }, true);
    vi.advanceTimersByTime(10 * 60_000);
    expect(socket.reconnect).not.toHaveBeenCalled();
    stop();
  });

  it("forgets the try once it opens again some other way, or the page lets it go", () => {
    vi.useFakeTimers();
    const socket = fakeSocket();
    const stop = retrySuperseded(socket, inView, noJitter);
    socket.store.setState({ phase: "stopped", stop: "superseded" }, true);
    socket.store.setState({ phase: "connecting", retries: 0 }, true);
    vi.advanceTimersByTime(60_000);
    expect(socket.reconnect).not.toHaveBeenCalled();

    socket.store.setState({ phase: "stopped", stop: "superseded" }, true);
    stop();
    vi.advanceTimersByTime(60_000);
    expect(socket.reconnect).not.toHaveBeenCalled();
  });
});
