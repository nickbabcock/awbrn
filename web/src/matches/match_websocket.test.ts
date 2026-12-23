import { afterEach, describe, expect, it, vi } from "vitest";
import { SOCKET_SESSION_ENDED } from "#/auth/socket_session.ts";
import { BUILD_ID, isSameBuild, SOCKET_STALE } from "#/build_id.ts";
import { socketUrl } from "#/sockets/reconnecting_socket.ts";
import {
  MATCH_SOCKET_CRASHED,
  MATCH_SOCKET_SUPERSEDED,
  MATCH_SOCKET_VOIDED,
} from "./match_protocol.ts";
import { matchConnection, matchSocketPath, stopForClose, takeFrame } from "./match_websocket.ts";

describe("the match socket's build", () => {
  it("is named on the upgrade", () => {
    const page = { protocol: "https:", host: "awbrn.test" };
    const url = socketUrl(page, matchSocketPath("m1", "slug"));
    expect(url.protocol).toBe("wss:");
    expect(url.pathname).toBe("/api/matches/m1/ws");
    expect(url.searchParams.get("build")).toBe(BUILD_ID);
    expect(url.searchParams.get("join")).toBe("slug");
    expect(socketUrl(page, matchSocketPath("m1", null)).search).toBe(`?build=${BUILD_ID}`);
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
    expect(stopForClose(SOCKET_STALE)).toBe("stale");
    expect(stopForClose(MATCH_SOCKET_SUPERSEDED)).toBe("superseded");
    expect(stopForClose(SOCKET_SESSION_ENDED)).toBe("signedOut");
  });

  it("stops for good on a match that crashed or was voided", () => {
    expect(stopForClose(MATCH_SOCKET_CRASHED)).toBe("crashed");
    expect(stopForClose(MATCH_SOCKET_VOIDED)).toBe("voided");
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
    // Its session ended, and the page has not asked who is signed in yet.
    expect(matchConnection({ ...socket, stopped: "signedOut" })).toBe("signedOut");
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
