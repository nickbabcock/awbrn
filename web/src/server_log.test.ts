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

  it("keeps an error's cause and a Durable Object call's retry flags", () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const overloaded = Object.assign(new Error("Durable Object is overloaded."), {
      retryable: true,
      overloaded: true,
    });

    logFailure(
      "match.turn_announce_failed",
      { matchId: "m1" },
      new Error("D1_ERROR: failed", { cause: new Error("SQLITE_BUSY") }),
    );
    logFailure("match.ratings_wake_failed", { matchId: "m1" }, overloaded);

    expect(logged.mock.calls[0]![0]).toMatchObject({ cause: "SQLITE_BUSY" });
    expect(logged.mock.calls[0]![0]).not.toHaveProperty("retryable");
    expect(logged.mock.calls[1]![0]).toMatchObject({
      error: "Durable Object is overloaded.",
      retryable: true,
      overloaded: true,
    });
    expect(logged.mock.calls[1]![0]).not.toHaveProperty("cause");
  });

  it("writes a thrown object that is not an Error as its JSON", () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});

    logFailure("match.alarm_failed", { matchId: "m1" }, { code: 7, reason: "gone" });

    expect(logged).toHaveBeenCalledExactlyOnceWith({
      event: "match.alarm_failed",
      matchId: "m1",
      error: '{"code":7,"reason":"gone"}',
    });
  });
});
