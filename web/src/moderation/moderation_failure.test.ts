import { describe, expect, it, vi } from "vitest";
import { matchCloseRequestSchema } from "#/matches/schemas.ts";
import { pageSafeError } from "#/server_error_middleware.ts";
import { SERVER_FAILURE_MESSAGE, UserFacingError } from "#/user_facing_error.ts";
import { actRefusal, failureStatus, isAlreadyDone } from "./moderation_failure.ts";
import { MODERATION_REASON_MAX_LENGTH, refusingReasons } from "./schemas.ts";

const ban = { act: "the ban", subject: "account" } as const;

describe("actRefusal", () => {
  it("reads the status of a refusal thrown as a Response", () => {
    expect(failureStatus(new Response("Forbidden", { status: 403 }))).toBe(403);
    expect(actRefusal(new Response("Forbidden", { status: 403 }), ban)).toEqual({
      title: "You can't act on this account",
      description: "Their rank may have changed since you opened them. Nothing was changed.",
      needsReload: true,
      outcome: "unchanged",
    });
    for (const subject of ["map", "match"] as const) {
      expect(
        actRefusal(new Response("Already done", { status: 409 }), { act: "it was done", subject }),
      ).toMatchObject({ title: `The ${subject} changed a moment ago`, outcome: "unchanged" });
    }
  });

  it("reads a lobby that is no longer open from its status", () => {
    expect(
      actRefusal(new Response("only an open lobby can be closed", { status: 409 }), {
        act: "the lobby closed",
        subject: "lobby",
      }),
    ).toMatchObject({ title: "That lobby is no longer open", needsReload: true });
  });

  it("says the outcome is unknown for any failure the server didn't explain", () => {
    for (const error of [new Error("boom"), new TypeError("Failed to fetch"), "nope"]) {
      expect(actRefusal(error, ban)).toEqual({
        title: "We couldn't confirm the ban",
        description: "It may have gone through anyway. Reload player to see their standing.",
        needsReload: true,
        outcome: "unknown",
      });
    }
    expect(
      actRefusal(new Response("Internal", { status: 500 }), {
        act: "the map was hidden",
        subject: "map",
      }).title,
    ).toBe("We couldn't confirm the map was hidden");
  });

  it("repeats a refusal the sheet was given in words", () => {
    expect(actRefusal(new UserFacingError("That name is reserved"), ban)).toEqual({
      title: "That name is reserved",
      description: "Nothing was changed.",
      needsReload: false,
      outcome: "unchanged",
    });
  });

  it("asks for a new sign-in without a reload", () => {
    expect(actRefusal(new Response("", { status: 401 }), ban)).toMatchObject({
      needsReload: false,
      outcome: "unchanged",
    });
  });
});

describe("isAlreadyDone", () => {
  it("holds only for the server's own word that the act was already done", () => {
    expect(isAlreadyDone(new Response("Map is already hidden", { status: 409 }))).toBe(true);
    expect(isAlreadyDone(new Response("Map not found", { status: 404 }))).toBe(true);
    expect(isAlreadyDone(new Response("only an open lobby can be closed", { status: 409 }))).toBe(
      true,
    );
    // The words alone are not the server's word: a status is.
    expect(isAlreadyDone(new Error("only an open lobby can be closed"))).toBe(false);
    expect(isAlreadyDone(new Response("Forbidden", { status: 403 }))).toBe(false);
    expect(isAlreadyDone(new Response("Internal", { status: 500 }))).toBe(false);
    expect(isAlreadyDone(new TypeError("Failed to fetch"))).toBe(false);
  });
});

describe("a reason the server turns down", () => {
  const validate = refusingReasons(matchCloseRequestSchema);
  const close = { act: "the lobby closed", subject: "lobby" } as const;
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
    expect(actRefusal(empty, close)).toMatchObject({
      title: "The reason is too short or too long",
      outcome: "unchanged",
    });

    const long = seen({
      matchId: "aaaaaaaaaaaaa",
      reason: "x".repeat(MODERATION_REASON_MAX_LENGTH + 1),
    });
    expect((long as Error).message).toBe("a reason is at most 500 characters");
    expect(actRefusal(long, close).title).toBe("The reason is too short or too long");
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
