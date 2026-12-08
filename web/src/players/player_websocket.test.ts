import { describe, expect, it, vi } from "vitest";
import { showTab } from "./player_websocket.ts";

describe("a tab the player hides or shows", () => {
  it("says so, and a shown one tries a dropped socket now", () => {
    const socket = { send: vi.fn(() => true), wake: vi.fn() };
    showTab(socket, false);
    expect(socket.wake).not.toHaveBeenCalled();
    showTab(socket, true);
    expect(socket.wake).toHaveBeenCalledOnce();
    expect(socket.send.mock.calls).toEqual([
      [JSON.stringify({ type: "visibility", visible: false })],
      [JSON.stringify({ type: "visibility", visible: true })],
    ]);
  });
});
