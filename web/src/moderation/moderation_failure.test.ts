import { describe, expect, it } from "vitest";
import { failureStatus, moderationFailure } from "./moderation_failure.ts";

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
