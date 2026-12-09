import { QueryClient } from "@tanstack/react-query";
import { describe, expect, it } from "vitest";
import { mapKeys } from "#/maps/maps.keys.ts";
import { matchKeys } from "#/matches/matches.keys.ts";
import { moderationKeys } from "#/moderation/moderation.keys.ts";
import { forgetViewerQueries } from "./forget_viewer.ts";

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
