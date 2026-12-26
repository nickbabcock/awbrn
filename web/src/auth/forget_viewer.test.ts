import { QueryClient } from "@tanstack/react-query";
import { describe, expect, it } from "vitest";
import { mapKeys } from "#/maps/maps.keys.ts";
import { matchKeys } from "#/matches/matches.keys.ts";
import { rankedKeys } from "#/matchmaking/matchmaking.keys.ts";
import { moderationKeys } from "#/moderation/moderation.keys.ts";
import { playerKeys, pushKeys } from "#/players/players.keys.ts";
import { forgetViewerQueries } from "./forget_viewer.ts";

describe("forgetViewerQueries", () => {
  it("removes every read of one viewer's own, and keeps the public ones", () => {
    const client = new QueryClient();
    const ownReads = [
      matchKeys.mine(),
      matchKeys.awaiting(),
      matchKeys.completed(),
      matchKeys.detail("privatematch1", null),
      matchKeys.detail("closedlobby01", "slug"),
      moderationKeys.player("someone"),
      moderationKeys.log({ limit: 10 }),
      mapKeys.map("hiddenmap001"),
      mapKeys.quota(true),
      rankedKeys.overview(),
      playerKeys.profile("someone"),
      pushKeys.subscription(),
    ];
    const anyone = [mapKeys.catalog(null), mapKeys.revision("hiddenmap001", 1), matchKeys.browse()];
    for (const key of [...ownReads, ...anyone]) client.setQueryData(key, { cached: true });

    forgetViewerQueries(client);

    for (const key of ownReads)
      expect(client.getQueryState(key), JSON.stringify(key)).toBeUndefined();
    for (const key of anyone) expect(client.getQueryData(key)).toEqual({ cached: true });
  });
});
