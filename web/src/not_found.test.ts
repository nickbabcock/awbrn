import { isNotFound } from "@tanstack/react-router";
import { describe, expect, it } from "vitest";
import { matchIdSchema } from "#/matches/match_id.ts";
import { notFoundMessage, requireParam, rethrowAsNotFound } from "./not_found.ts";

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

describe("rethrowAsNotFound", () => {
  it("turns a not-found error into the router's not found", () => {
    expect(isNotFound(thrown(() => rethrowAsNotFound(new Error("match not found"))))).toBe(true);
  });

  it("rethrows anything else as it was", () => {
    const failure = new Error("match service unavailable");
    expect(thrown(() => rethrowAsNotFound(failure))).toBe(failure);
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
