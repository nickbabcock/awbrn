import { createFileRoute } from "@tanstack/react-router";
import { sessionQueryOptions } from "#/auth/auth.queries.ts";
import {
  mapCatalogQueryOptions,
  mapQueryOptions,
  mapRevisionQueryOptions,
} from "#/maps/maps.queries.ts";
import { mapIdSchema } from "#/maps/schemas.ts";
import { aiProfileDisplay } from "#/matches/ai_profiles.ts";
import { myMatchesQueryOptions } from "#/matches/matches.queries.ts";
import type { AiProfileId } from "#/matches/schemas.ts";
import { NewMatchPage } from "#/matches/screens/NewMatchPage.tsx";
import { pageHead } from "#/site_head.ts";

/**
 * The map the screen opens on, when it was chosen somewhere else.
 *
 * A map's own page hands off to here, so the address carries the map and the
 * screen starts on it. Anything that is not a map id is dropped rather than
 * refused: a bad address opens the board, which is where the screen starts
 * anyway.
 */
export interface NewMatchSearch {
  /** The CPU to open against. */
  cpu?: AiProfileId;
  map?: string;
}

export const Route = createFileRoute("/matches/new")({
  validateSearch: (search: Record<string, unknown>): NewMatchSearch => {
    const chosen = mapIdSchema.safeParse(search.map);
    const cpu = aiProfileDisplay(typeof search.cpu === "string" ? search.cpu : null)?.id;
    // Named even when dropped: the router keeps what is left out as it was typed.
    return { cpu, map: chosen.data };
  },
  loaderDeps: ({ search }) => ({ map: search.map }),
  // The form opens on a map, its seats and its dock in the first paint: the
  // board's first page (whose first card is the default map), the map handed
  // over from its own page, and the chosen map's seats. A read that fails is
  // left to the screen, which says so with a Retry.
  loader: async ({ context, deps }) => {
    const session = await context.queryClient.ensureQueryData(sessionQueryOptions());
    const [catalog, handedOver] = await Promise.all([
      context.queryClient.ensureInfiniteQueryData(mapCatalogQueryOptions()).catch(() => null),
      deps.map
        ? context.queryClient.ensureQueryData(mapQueryOptions(deps.map)).catch(() => null)
        : null,
      // The commander the host opens on is the last one they chose.
      session
        ? context.queryClient.ensureQueryData(myMatchesQueryOptions()).catch(() => null)
        : null,
    ]);
    const chosen = handedOver ?? catalog?.pages[0]?.maps[0] ?? null;
    if (chosen) {
      await context.queryClient
        .ensureQueryData(mapRevisionQueryOptions(chosen.mapId, chosen.revision))
        .catch(() => undefined);
    }
  },
  head: () => pageHead("New match"),
  component: NewMatchRouteComponent,
});

function NewMatchRouteComponent() {
  const { cpu, map } = Route.useSearch();
  return <NewMatchPage chosenCpu={cpu} chosenMapId={map} />;
}
