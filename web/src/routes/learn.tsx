import { createFileRoute } from "@tanstack/react-router";
import { LearnPage } from "#/learn/LearnPage.tsx";
import { pageHead } from "#/site_head.ts";

export interface LearnSearch {
  lesson?: string;
}

export const Route = createFileRoute("/learn")({
  // The page shows the map for one it does not know.
  validateSearch: ({ lesson }: Record<string, unknown>): LearnSearch =>
    typeof lesson === "string" ? { lesson } : {},
  head: () => pageHead("Learn to play"),
  component: LearnRouteComponent,
});

function LearnRouteComponent() {
  return <LearnPage lessonId={Route.useSearch().lesson} />;
}
