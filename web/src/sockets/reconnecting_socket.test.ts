import { afterEach, describe, expect, it, vi } from "vitest";
import { SOCKET_SESSION_ENDED } from "#/auth/socket_session.ts";
import { BUILD_ID, SOCKET_STALE } from "#/build_id.ts";
import {
  newVersion,
  ReconnectingSocket,
  reopenIfSignedIn,
  socketUrl,
  stopForSite,
  type SiteStop,
} from "./reconnecting_socket.ts";
import { socketStatus } from "./socket_machine.ts";

/** A socket that does what the test says, and records what it was told. */
class FakeSocket extends EventTarget {
  readyState: number = WebSocket.CONNECTING;
  sent: string[] = [];
  closed = false;
  constructor(readonly url: URL) {
    super();
  }
  send(data: string) {
    this.sent.push(data);
  }
  close() {
    this.closed = true;
  }
  open() {
    this.readyState = WebSocket.OPEN;
    this.dispatchEvent(new Event("open"));
  }
  frame(data: string) {
    this.dispatchEvent(Object.assign(new Event("message"), { data }));
  }
  drop(code = 1006) {
    this.readyState = WebSocket.CLOSED;
    this.dispatchEvent(Object.assign(new Event("close"), { code }));
  }
}

function made() {
  const sockets: FakeSocket[] = [];
  const socket = new ReconnectingSocket<SiteStop | "failed">(stopForSite, (url) => {
    const ws = new FakeSocket(url);
    sockets.push(ws);
    return ws as unknown as WebSocket;
  });
  const heard: string[] = [];
  socket.store.subscribe((state) => heard.push(socketStatus(state)));
  const ports = {
    receive: (data: string) => heard.push(`frame ${data}`),
    opened: () => heard.push("opened"),
  };
  return { socket, sockets, heard, ports };
}

const URL_ = socketUrl({ protocol: "https:", host: "awbrn.test" }, "/api/player/ws");

describe("a reconnecting socket", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    newVersion.setState({ isOut: false });
  });

  it("names the page's build, and says each change before the frames after it", () => {
    expect(URL_.href).toBe(`wss://awbrn.test/api/player/ws?build=${BUILD_ID}`);
    const { socket, sockets, heard, ports } = made();
    socket.start(URL_, ports);
    expect(socket.send("early")).toBe(false);
    sockets[0]!.open();
    sockets[0]!.frame("one");
    expect(socket.send("late")).toBe(true);
    expect(sockets[0]!.sent).toEqual(["late"]);
    expect(heard).toEqual(["connecting", "connected", "opened", "frame one"]);
  });

  it("tries again after its backoff, and not after a stale close", () => {
    vi.useFakeTimers();
    const { socket, sockets, ports } = made();
    socket.start(URL_, ports);
    sockets[0]!.open();
    sockets[0]!.drop();
    expect(socket.store.getState()).toEqual({ phase: "waiting", retries: 1 });
    vi.advanceTimersByTime(1_200);
    expect(sockets).toHaveLength(2);

    sockets[1]!.drop(SOCKET_STALE);
    expect(socket.store.getState()).toEqual({ phase: "stopped", stop: "stale" });
    vi.advanceTimersByTime(60_000);
    socket.wake();
    expect(sockets).toHaveLength(2);
    // Only the player opens it again.
    socket.reconnect();
    expect(sockets).toHaveLength(3);
  });

  it("opens again after its session ended only if somebody is signed in now", async () => {
    const { socket, sockets, ports } = made();
    let isSignedIn = false;
    const ask = vi.fn(() => Promise.resolve(isSignedIn));
    const stop = reopenIfSignedIn(socket, ask);
    socket.start(URL_, ports);
    sockets[0]!.open();
    expect(ask).not.toHaveBeenCalled();
    sockets[0]!.drop(SOCKET_SESSION_ENDED);
    await Promise.resolve();
    expect(ask).toHaveBeenCalledOnce();
    expect(sockets).toHaveLength(1);
    expect(socket.store.getState()).toEqual({ phase: "stopped", stop: "signedOut" });
    expect(newVersion.getState().isOut).toBe(false);

    // The browser holds another session, as after signing in in another tab.
    isSignedIn = true;
    socket.reconnect();
    sockets[1]!.drop(SOCKET_SESSION_ENDED);
    await vi.waitFor(() => expect(sockets).toHaveLength(3));

    // A page that went away while it asked opens nothing.
    sockets[2]!.drop(SOCKET_SESSION_ENDED);
    socket.end();
    await Promise.resolve();
    await Promise.resolve();
    expect(sockets).toHaveLength(3);

    stop();
    socket.start(URL_, ports);
    sockets[3]!.drop(SOCKET_SESSION_ENDED);
    expect(ask).toHaveBeenCalledTimes(3);
    socket.end();
  });

  it("does not hear a socket it let go of", () => {
    vi.useFakeTimers();
    const { socket, sockets, heard, ports } = made();
    socket.start(URL_, ports);
    sockets[0]!.open();
    socket.reconnect();
    expect(sockets[0]!.closed).toBe(true);
    sockets[0]!.frame("old");
    sockets[0]!.drop();
    socket.halt("stale");
    expect(sockets[1]!.closed).toBe(true);
    socket.end();
    vi.advanceTimersByTime(60_000);
    expect(sockets).toHaveLength(2);
    expect(heard).not.toContain("frame old");
    expect(heard.slice(-2)).toEqual(["disconnected", "disabled"]);
  });

  it("lets a dropped socket be woken, past its backoff", () => {
    vi.useFakeTimers();
    vi.spyOn(Math, "random").mockReturnValue(0);
    const { socket, sockets, ports } = made();
    socket.start(URL_, ports);
    sockets[0]!.drop();
    vi.advanceTimersByTime(900);
    socket.wake();
    expect(sockets).toHaveLength(2);
    // The backoff it skipped opens nothing, even once the next drop waits.
    sockets[1]!.drop();
    vi.advanceTimersByTime(200);
    expect(sockets).toHaveLength(2);
    vi.advanceTimersByTime(800);
    expect(sockets).toHaveLength(3);
  });

  it("stops for good, and hears no more, when the page cannot take a frame", () => {
    vi.useFakeTimers();
    const { socket, sockets, heard } = made();
    socket.start(URL_, {
      receive: (data) => {
        heard.push(`frame ${data}`);
        if (data === "bad") socket.halt("failed");
      },
    });
    sockets[0]!.open();
    sockets[0]!.frame("bad");
    sockets[0]!.frame("after");
    sockets[0]!.drop();
    vi.advanceTimersByTime(60_000);
    expect(sockets[0]!.closed).toBe(true);
    expect(sockets).toHaveLength(1);
    expect(socket.store.getState()).toEqual({ phase: "stopped", stop: "failed" });
    expect(heard).toEqual(["connecting", "connected", "frame bad", "disconnected"]);
    // Only a stale close says the site has a new version.
    expect(newVersion.getState().isOut).toBe(false);
  });

  it("has let the old socket go by the time anybody hears of the new state", () => {
    const { socket, sockets, ports } = made();
    socket.start(URL_, ports);
    sockets[0]!.open();
    const writable: boolean[] = [];
    socket.store.subscribe(() => writable.push(socket.send("now?")));
    socket.reconnect();
    // Signed out: the socket is let go, and says it is not wanted.
    sockets[1]!.open();
    socket.end();
    expect(writable).toEqual([false, true, false]);
    expect(sockets[0]!.sent).toEqual([]);
    expect(sockets[1]!.closed).toBe(true);
    expect(socket.store.getState()).toEqual({ phase: "disabled" });
  });

  it("says the site has a new version once a socket is told its build is stale", () => {
    const { socket, sockets, ports } = made();
    socket.start(URL_, ports);
    expect(newVersion.getState().isOut).toBe(false);
    sockets[0]!.drop(SOCKET_STALE);
    expect(newVersion.getState().isOut).toBe(true);
  });
});
