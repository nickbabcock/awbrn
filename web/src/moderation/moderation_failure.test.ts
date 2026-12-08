import { describe, expect, it, vi } from "vitest";
import { matchCloseRequestSchema } from "#/matches/schemas.ts";
import { pageSafeError } from "#/server_error_middleware.ts";
import { SERVER_FAILURE_MESSAGE } from "#/user_facing_error.ts";
import { failureStatus, moderationFailure } from "./moderation_failure.ts";
import { MODERATION_REASON_MAX_LENGTH, refusingReasons } from "./schemas.ts";

describe("moderationFailure", () => {
  it("reads the status of a refusal thrown as a Response", () => {
    expect(failureStatus(new Response("Forbidden", { status: 403 }))).toBe(403);
    expect(moderationFailure(new Response("Forbidden", { status: 403 }), "no")).toBe(
      "That is beyond what your role may do",
    );
    expect(moderationFailure(new Response("Map is already hidden", { status: 409 }), "no")).toBe(
      "Somebody changed it first; reload to see it",
    );
  });

  it("reads the server's words from an error, and falls back otherwise", () => {
    expect(moderationFailure(new Error("only an open lobby can be closed"), "no")).toBe(
      "That lobby is no longer open",
    );
    expect(moderationFailure(new Error("boom"), "The ban did not go through")).toBe(
      "The ban did not go through",
    );
  });
});

describe("a reason the server turns down", () => {
  const validate = refusingReasons(matchCloseRequestSchema);
  const request = new Request("https://awbrn.test/_serverFn/close");

  /** What the console makes of a request the validator throws on. */
  function seen(input: unknown) {
    let thrown: unknown;
    try {
      validate(input as never);
    } catch (error) {
      thrown = error;
    }
    return pageSafeError(thrown, request, "closeLobbyFn");
  }

  it("reaches the console in the schema's words, whether empty or too long", () => {
    const empty = seen({ matchId: "aaaaaaaaaaaaa", reason: "  " });
    expect((empty as Error).message).toBe("a reason is at least 3 characters");
    expect(moderationFailure(empty, "no")).toBe("The reason is too short or too long");

    const long = seen({
      matchId: "aaaaaaaaaaaaa",
      reason: "x".repeat(MODERATION_REASON_MAX_LENGTH + 1),
    });
    expect((long as Error).message).toBe("a reason is at most 500 characters");
    expect(moderationFailure(long, "no")).toBe("The reason is too short or too long");
  });

  it("keeps anything else wrong with the request off the page", () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const shown = seen({ matchId: "zz", reason: "abusive name" });
      expect((shown as Error).message).toBe(SERVER_FAILURE_MESSAGE);
    } finally {
      vi.restoreAllMocks();
    }
  });
});
