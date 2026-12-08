import { createFileRoute } from "@tanstack/react-router";
import { PlannerPage } from "#/planner/PlannerPage.tsx";
import { pageHead } from "#/site_head.ts";

export const Route = createFileRoute("/planner")({
  head: () => pageHead("Planner"),
  component: PlannerPage,
});
