import { createFileRoute } from "@tanstack/react-router";
import { ReplayPage } from "#/replay/ReplayPage.tsx";
import { pageHead } from "#/site_head.ts";

export const Route = createFileRoute("/replay")({
  head: () => pageHead("Replays"),
  component: ReplayPage,
});
