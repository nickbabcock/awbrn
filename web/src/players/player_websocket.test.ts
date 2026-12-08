import { describe, expect, it, vi } from "vitest";
import { createStore } from "zustand/vanilla";
import { SOCKET_STALE } from "#/build_id.ts";
import type { SocketState } from "#/sockets/socket_machine.ts";
import { PLAYER_SOCKET_SUPERSEDED } from "./player_protocol.ts";
import { playerSocketStop, retriesAfterClose, showTab } from "./player_websocket.ts";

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

  it("takes back a socket it gave up while hidden, once shown", () => {
    const socket = fakeSocket({ phase: "stopped", stop: "superseded" });
    showTab(socket, false);
    expect(socket.reconnect).not.toHaveBeenCalled();
    showTab(socket, true);
    expect(socket.reconnect).toHaveBeenCalledOnce();
  });

  it("leaves a socket stopped for a new version stopped", () => {
    const socket = fakeSocket({ phase: "stopped", stop: "stale" });
    showTab(socket, true);
    expect(socket.reconnect).not.toHaveBeenCalled();
  });
});

describe("a player's socket that closed", () => {
  it("is tried again after any drop, in view or not", () => {
    for (const code of [1000, 1006, 1009, 1011, 4029]) {
      expect(retriesAfterClose(code, true), String(code)).toBe(true);
      expect(retriesAfterClose(code, false), String(code)).toBe(true);
      expect(playerSocketStop(code, false), String(code)).toBeNull();
    }
  });

  it("waits to be looked at when the player opened too many others", () => {
    // Two hidden tabs past the limit would otherwise take turns closing each other.
    expect(retriesAfterClose(PLAYER_SOCKET_SUPERSEDED, false)).toBe(false);
    expect(playerSocketStop(PLAYER_SOCKET_SUPERSEDED, false)).toBe("superseded");
    // The tab being read takes a socket back, and the host closes a hidden one.
    expect(retriesAfterClose(PLAYER_SOCKET_SUPERSEDED, true)).toBe(true);
    expect(playerSocketStop(PLAYER_SOCKET_SUPERSEDED, true)).toBeNull();
  });

  it("stops for a new version, in view or not", () => {
    expect(playerSocketStop(SOCKET_STALE, true)).toBe("stale");
    expect(playerSocketStop(SOCKET_STALE, false)).toBe("stale");
  });
});
