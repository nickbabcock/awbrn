import { afterEach, describe, expect, it, vi } from "vitest";
import { BUILD_ID, isSameBuild } from "#/build_id.ts";
import { MATCH_SOCKET_STALE, MATCH_SOCKET_SUPERSEDED } from "./match_protocol.ts";
import {
  matchConnection,
  matchSocketUrl,
  socketStatusKeeper,
  stopForClose,
  takeFrame,
  type SocketStatus,
} from "./match_websocket.ts";

describe("the match socket's build", () => {
  it("is named on the upgrade", () => {
    const url = matchSocketUrl({ protocol: "https:", host: "awbrn.test" }, "m1", "slug");
    expect(url.protocol).toBe("wss:");
    expect(url.pathname).toBe("/api/matches/m1/ws");
    expect(url.searchParams.get("build")).toBe(BUILD_ID);
    expect(url.searchParams.get("join")).toBe("slug");
  });

  it("is the same on both sides, or anything for a dev host", () => {
    expect(isSameBuild("b1", "b1")).toBe(true);
    expect(isSameBuild("dev", "b1")).toBe(true);
    expect(isSameBuild("dev", null)).toBe(true);
    // A built host answers its own build alone, never a dev page.
    expect(isSameBuild("b1", "dev")).toBe(false);
    expect(isSameBuild("b2", "b1")).toBe(false);
    expect(isSameBuild("b2", null)).toBe(false);
  });
});

describe("a match socket that closes", () => {
  it("stops for good when a reload or another tab is the only way on", () => {
    expect(stopForClose(MATCH_SOCKET_STALE)).toBe("stale");
    expect(stopForClose(MATCH_SOCKET_SUPERSEDED)).toBe("superseded");
  });

  it("is tried again on any other close", () => {
    for (const code of [1000, 1001, 1006, 1011]) expect(stopForClose(code)).toBeNull();
  });
});

describe("the connection the page shows", () => {
  const socket = {
    isSignedOut: false,
    status: "disconnected",
    stopped: null,
    hasConnected: true,
    isRefused: true,
  } as const;

  it("is stopped, not reconnecting, once the socket stopped for good", () => {
    // The header then offers no Reconnect: the notice carries the way on.
    for (const stopped of ["stale", "superseded", "failed"] as const) {
      expect(matchConnection({ ...socket, stopped })).toBe("stopped");
    }
    expect(matchConnection(socket)).toBe("reconnecting");
  });

  it("is stopped, not refused, when the first connection is told to reload", () => {
    // So no "could not be reached" notice stands beside the reload notice.
    const first = { ...socket, hasConnected: false };
    expect(matchConnection({ ...first, stopped: "stale" })).toBe("stopped");
    expect(matchConnection(first)).toBe("refused");
  });

  it("is live, connecting or signed out as before", () => {
    expect(matchConnection({ ...socket, status: "connected" })).toBe("connected");
    expect(
      matchConnection({ ...socket, status: "connecting", hasConnected: false, isRefused: false }),
    ).toBe("connecting");
    expect(matchConnection({ ...socket, isSignedOut: true, stopped: "stale" })).toBe("signedOut");
  });
});

describe("a frame from the match", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("is handed to the page", () => {
    const onMessage = vi.fn();
    expect(takeFrame(JSON.stringify({ type: "clock" }), onMessage)).toBe(true);
    expect(onMessage).toHaveBeenCalledWith({ type: "clock" });
  });

  it("is said not taken, and logged, when the page throws on it or it is not JSON", () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const failing = () => {
      throw new Error("the page misread it");
    };
    expect(takeFrame(JSON.stringify({ type: "playerUpdate" }), failing)).toBe(false);
    expect(logged).toHaveBeenLastCalledWith(
      expect.stringContaining("playerUpdate"),
      expect.objectContaining({ message: "the page misread it" }),
    );
    expect(takeFrame("{", vi.fn())).toBe(false);
    expect(logged).toHaveBeenCalledTimes(2);
  });
});

describe("the socket's status", () => {
  it("is heard as each change is made, whole, and shown alike", () => {
    const shown: SocketStatus[] = [];
    const heard: [string, string | null][] = [];
    let listener: ((status: string, stopped: string | null) => void) | undefined;
    const report = socketStatusKeeper(
      (now) => shown.push(now),
      () => listener,
    );
    // Nobody listening yet: the change is still kept, and shown.
    report({ status: "connecting" });
    listener = (status, stopped) => heard.push([status, stopped]);
    report({ status: "connected" });
    report({ status: "disconnected", stopped: "failed" });
    // A notice cleared keeps the status it came with.
    report({ stopped: null });
    expect(heard).toEqual([
      ["connected", null],
      ["disconnected", "failed"],
      ["disconnected", null],
    ]);
    expect(shown.at(-1)).toEqual({ status: "disconnected", stopped: null });
    expect(shown).toHaveLength(4);
  });
});
