import { createFileRoute, notFound } from "@tanstack/react-router";
import { requireSignIn } from "#/auth/sign_in_redirect.ts";
import { SectionNotFound } from "#/components/NotFound.tsx";
import { mapQueryOptions } from "#/maps/maps.queries.ts";
import { mapIdSchema } from "#/maps/schemas.ts";
import { MapEditorPage } from "#/maps/screens/MapEditorPage.tsx";
import { requireParam } from "#/not_found.ts";
import { pageHead } from "#/site_head.ts";

export const Route = createFileRoute("/maps/$mapId_/edit")({
  beforeLoad: ({ context, location }) => requireSignIn(context.queryClient, location.href),
  loader: async ({ context, params }) => {
    requireParam(mapIdSchema, params.mapId);
    const map = await context.queryClient.ensureQueryData(mapQueryOptions(params.mapId));
    if (!map) throw notFound();
    return { name: map.name };
  },
  head: ({ loaderData }) => pageHead(loaderData ? `Edit ${loaderData.name}` : "Edit map"),
  notFoundComponent: () => <SectionNotFound title="Map not found" />,
  component: EditMapRouteComponent,
});

function EditMapRouteComponent() {
  return <MapEditorPage mapId={Route.useParams().mapId} />;
}
