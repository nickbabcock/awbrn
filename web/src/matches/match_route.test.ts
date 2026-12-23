import { isRedirect } from "@tanstack/react-router";
import { describe, expect, it } from "vitest";
import { Route } from "#/routes/matches/$matchId.tsx";

const MATCH_ID = "aaaaaaaaaaaaa";
const INVITE = "abc123";

/** Loads the match page at the address `join` gives, for a match answered as `match`. */
async function load(join: string | null, match: object) {
  const queryClient = {
    ensureQueryData: async ({ queryKey }: { queryKey: readonly unknown[] }) =>
      queryKey[0] === "matches" ? { participants: [], ...match } : null,
  };
  const loader = Route.options.loader as unknown as (context: unknown) => Promise<unknown>;
  return loader({
    context: { queryClient },
    deps: { joinSlug: join },
    params: { matchId: MATCH_ID },
  }).catch((error: unknown) => error);
}

describe("the address of a private lobby", () => {
  it("takes on the invite for the host, who is the one told it", async () => {
    const outcome = await load(null, { phase: "lobby", joinSlug: INVITE });

    expect(isRedirect(outcome) && outcome.options).toMatchObject({
      replace: true,
      search: { join: INVITE },
    });
  });

  it.each([
    ["once it holds the invite", INVITE, { phase: "lobby", joinSlug: INVITE }],
    ["for a guest, who is not told it", INVITE, { phase: "lobby", joinSlug: null }],
    ["for a match under way", null, { phase: "active", joinSlug: INVITE }],
  ])("stays as it is %s", async (_when, join, match) => {
    expect(await load(join, match)).toBeUndefined();
  });
});
