import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { describe, expect, it } from "vitest";
import { mapKeys } from "#/maps/maps.keys.ts";
import { matchKeys } from "#/matches/matches.keys.ts";
import { rankedKeys } from "#/matchmaking/matchmaking.keys.ts";
import { moderationKeys } from "#/moderation/moderation.keys.ts";
import { playerKeys } from "#/players/players.keys.ts";
import { authKeys } from "./auth.keys.ts";
import { forgetPlayerQueries, forgetViewerQueries } from "./forget_viewer.ts";
import { recheckSession } from "./recheck_session.ts";

describe("forgetViewerQueries", () => {
  it("removes what staff read, so the next viewer cannot be shown it", () => {
    const client = new QueryClient();
    const staffOnly = [
      matchKeys.detail("privatematch1", null),
      matchKeys.detail("closedlobby01", "slug"),
      moderationKeys.player("someone"),
      moderationKeys.log({ limit: 10 }),
      mapKeys.map("hiddenmap001"),
    ];
    const anyone = [mapKeys.catalog(null), mapKeys.revision("hiddenmap001", 1), matchKeys.browse()];
    for (const key of [...staffOnly, ...anyone]) client.setQueryData(key, { cached: true });

    forgetViewerQueries(client);

    for (const key of staffOnly)
      expect(client.getQueryState(key), JSON.stringify(key)).toBeUndefined();
    for (const key of anyone) expect(client.getQueryData(key)).toEqual({ cached: true });
  });
});

describe("recheckSession", () => {
  const someone = { user: { id: "u1", name: "Someone", role: "user" } };

  it("drops what is on screen only at the next sign-in once nobody is signed in", async () => {
    const client = new QueryClient();
    client.setQueryData(authKeys.session(), someone);
    const onScreen = matchKeys.detail("activematch01", null);
    const gone = [
      matchKeys.detail("privatematch1", null),
      matchKeys.mine(),
      matchKeys.awaiting(),
      rankedKeys.all,
      playerKeys.all,
    ];
    for (const key of [onScreen, ...gone]) client.setQueryData(key, { cached: true });
    const leave = new QueryObserver(client, {
      queryKey: onScreen,
      staleTime: Number.POSITIVE_INFINITY,
    }).subscribe(() => {});

    expect(await recheckSession(client, (() => Promise.resolve(null)) as never)).toBe(false);

    expect(client.getQueryData(authKeys.session())).toBeNull();
    for (const key of gone) expect(client.getQueryState(key), JSON.stringify(key)).toBeUndefined();
    expect(client.getQueryData(onScreen)).toEqual({ cached: true });
    leave();

    // What signing in does.
    forgetPlayerQueries(client);
    expect(client.getQueryState(onScreen)).toBeUndefined();
  });

  it("keeps everything when the browser holds another session", async () => {
    const client = new QueryClient();
    client.setQueryData(authKeys.session(), null);
    client.setQueryData(matchKeys.mine(), { cached: true });

    expect(await recheckSession(client, (() => Promise.resolve(someone)) as never)).toBe(true);

    expect(client.getQueryData(authKeys.session())).toEqual(someone);
    expect(client.getQueryData(matchKeys.mine())).toEqual({ cached: true });
  });
});
