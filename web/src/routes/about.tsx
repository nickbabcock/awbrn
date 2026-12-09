import { createFileRoute } from "@tanstack/react-router";
import { AboutPage } from "#/about/AboutPage.tsx";
import { pageHead } from "#/site_head.ts";

export const Route = createFileRoute("/about")({
  head: () => pageHead("About"),
  component: AboutPage,
});
