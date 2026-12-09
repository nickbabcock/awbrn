import { createFileRoute, notFound } from "@tanstack/react-router";
import { SectionNotFound } from "#/components/NotFound.tsx";
import { mapQueryOptions } from "#/maps/maps.queries.ts";
import { mapIdSchema } from "#/maps/schemas.ts";
import { MapPage } from "#/maps/screens/MapPage.tsx";
import { requireParam } from "#/not_found.ts";
import { pageHead } from "#/site_head.ts";

export const Route = createFileRoute("/maps/$mapId")({
  loader: async ({ context, params }) => {
    requireParam(mapIdSchema, params.mapId);
    const map = await context.queryClient.ensureQueryData(mapQueryOptions(params.mapId));
    if (!map) throw notFound();
    return { name: map.name };
  },
  head: ({ loaderData }) => pageHead(loaderData?.name ?? "Map"),
  notFoundComponent: () => <SectionNotFound title="Map not found" />,
  component: MapRouteComponent,
});

function MapRouteComponent() {
  return <MapPage mapId={Route.useParams().mapId} />;
}
