import { createFileRoute } from "@tanstack/react-router";
import { recordCrash } from "#/crash_report.server.ts";

export const Route = createFileRoute("/api/crash-reports")({
  server: { handlers: { POST: ({ request }) => recordCrash(request) } },
});
