import { isRedirect } from "@tanstack/react-router";
import { describe, expect, it } from "vitest";
import { Route as HistoryRoute } from "#/routes/my/history.tsx";
import { Route as MyMatchesRoute } from "#/routes/my/matches.tsx";
import { Route as RankedRoute } from "#/routes/ranked.tsx";
import { signInReturn } from "./sign_in_redirect.ts";

describe("where sign-in returns to", () => {
  it("returns to a path on this site", () => {
    expect(signInReturn("/maps/new?from=s7nsjmlzp9o3")).toBe("/maps/new?from=s7nsjmlzp9o3");
  });

  it("never leaves the site", () => {
    for (const value of [
      "//evil.com",
      "/\\evil.com",
      "/\\/evil.com",
      "https://evil.com",
      "evil.com",
      "/\t/evil.com",
      "/\n/evil.com",
      "/.//evil.com",
    ]) {
      expect(signInReturn(value)).toBeUndefined();
    }
    expect(signInReturn(undefined)).toBeUndefined();
  });
});

describe("a members-only page opened signed out", () => {
  it.each([
    ["/ranked?pool=live", RankedRoute],
    ["/my/matches", MyMatchesRoute],
    ["/my/history", HistoryRoute],
  ])("comes back to %s after sign-in", async (href, route) => {
    const beforeLoad = route.options.beforeLoad as unknown as (context: unknown) => Promise<void>;
    const refused = await beforeLoad({
      context: { queryClient: { ensureQueryData: async () => null } },
      location: { href },
    }).catch((error: unknown) => error);

    expect(isRedirect(refused) && refused.options).toMatchObject({
      search: { redirect: href },
      to: "/auth",
    });
  });
});
