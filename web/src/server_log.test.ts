import { afterEach, describe, expect, it, vi } from "vitest";
import { logFailure } from "./server_log.ts";

afterEach(() => {
  vi.restoreAllMocks();
});

describe("a logged failure", () => {
  it("is one object: the event, its fields, then the error and its cause", () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});

    logFailure(
      "match.alarm_failed",
      { matchId: "m1", retryCount: 2 },
      new TypeError("no alarm", { cause: new Error("SQLITE_BUSY") }),
    );

    expect(logged).toHaveBeenCalledExactlyOnceWith({
      event: "match.alarm_failed",
      matchId: "m1",
      retryCount: 2,
      error: "no alarm",
      errorName: "TypeError",
      stack: expect.stringContaining("no alarm"),
      cause: "SQLITE_BUSY",
    });
  });

  it("keeps a thrown value that is not an Error, cut to length", () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});

    logFailure("ratings.drain_failed", { pool: "std" }, "x".repeat(2_000));

    expect(logged).toHaveBeenCalledExactlyOnceWith({
      event: "ratings.drain_failed",
      pool: "std",
      error: `${"x".repeat(500)}…`,
    });
  });
});
