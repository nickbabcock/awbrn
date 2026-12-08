import { afterEach, describe, expect, it, vi } from "vitest";
import { logFailure } from "./server_log.ts";

describe("a logged failure", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("is one object: the event, its fields, then the error's message", () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});

    logFailure("match.alarm_failed", { matchId: "m1", retryCount: 2 }, new TypeError("no alarm"));

    expect(logged).toHaveBeenCalledExactlyOnceWith({
      event: "match.alarm_failed",
      matchId: "m1",
      retryCount: 2,
      error: "no alarm",
      errorName: "TypeError",
      stack: expect.stringContaining("no alarm"),
    });
  });

  it("keeps a thrown value that is not an Error, cut to length", () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});

    logFailure("ratings.drain_failed", { pool: "std" }, "x".repeat(2_000));

    const [entry] = logged.mock.calls[0]!;
    expect(entry).toEqual({
      event: "ratings.drain_failed",
      pool: "std",
      error: expect.any(String),
    });
    expect((entry as { error: string }).error).toHaveLength(501);
  });
});
