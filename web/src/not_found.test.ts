import { isNotFound } from "@tanstack/react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import { matchIdSchema } from "#/matches/match_id.ts";
import { MATCH_NOT_FOUND } from "#/matches/match_id.ts";
import { pageSafeError } from "#/server_error_middleware.ts";
import { UserFacingError } from "#/user_facing_error.ts";
import { notFoundMessage, notFoundOn, requireParam } from "./not_found.ts";

function thrown(run: () => unknown): unknown {
  try {
    run();
  } catch (error) {
    return error;
  }
  throw new Error("expected a throw");
}

describe("notFoundMessage", () => {
  it("titles a server function's not found", () => {
    expect(notFoundMessage(new Error("match not found"))).toBe("Match not found");
    expect(notFoundMessage(new Error("Map not found."))).toBe("Map not found");
  });

  it("is null for any other error", () => {
    expect(notFoundMessage(new Error("D1_ERROR: no such table: matches"))).toBeNull();
    expect(notFoundMessage(new Error('[{"code":"too_small","path":["matchId"]}]'))).toBeNull();
    expect(notFoundMessage("match not found")).toBeNull();
  });
});

describe("notFoundOn", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  const onMissingMatch = notFoundOn(MATCH_NOT_FOUND);

  it("turns the server function's own not found into the router's", () => {
    expect(isNotFound(thrown(() => onMissingMatch(new Error(MATCH_NOT_FOUND))))).toBe(true);
  });

  it("keeps an internal failure that also ends in not found an error", () => {
    const failure = new Error("Map content not found");
    expect(thrown(() => onMissingMatch(failure))).toBe(failure);
  });

  it("still sees the missing match once the server's error filter has passed it", () => {
    // What getMatchFn throws for a match it does not hold, as the page gets it.
    const missing = pageSafeError(
      new UserFacingError(MATCH_NOT_FOUND),
      new Request("https://awbrn.test/matches/aaaaaaaaaaaaa"),
      "getMatchFn",
    );
    expect(isNotFound(thrown(() => onMissingMatch(missing)))).toBe(true);
  });

  it("is an error, not a 404, when the filter hid a plain Error's words", () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const hidden = pageSafeError(
      new Error(MATCH_NOT_FOUND),
      new Request("https://awbrn.test/matches/aaaaaaaaaaaaa"),
      "getMatchFn",
    );
    expect(isNotFound(thrown(() => onMissingMatch(hidden)))).toBe(false);
  });

  it("rethrows anything else as it was", () => {
    const failure = new Error("match service unavailable");
    expect(thrown(() => onMissingMatch(failure))).toBe(failure);
  });
});

describe("requireParam", () => {
  it("is not found for an address the schema refuses", () => {
    expect(isNotFound(thrown(() => requireParam(matchIdSchema, "zzzz")))).toBe(true);
    expect(isNotFound(thrown(() => requireParam(matchIdSchema, "AAAAAAAAAAAAA")))).toBe(true);
  });

  it("lets a well-formed id through", () => {
    expect(() => requireParam(matchIdSchema, "aaaaaaaaaaaaa")).not.toThrow();
  });
});
