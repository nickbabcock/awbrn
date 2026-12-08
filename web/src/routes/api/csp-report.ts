import { createFileRoute } from "@tanstack/react-router";
import { handleCspReport } from "#/csp_report.ts";
import { rateLimitBindings, requestActorKey } from "#/rate_limit.ts";

export const Route = createFileRoute("/api/csp-report")({
  server: {
    handlers: {
      POST: ({ request }) =>
        handleCspReport(request, {
          allow: async () => {
            const { success } = await rateLimitBindings().CSP_REPORT_RATE_LIMITER.limit({
              key: requestActorKey(request),
            });
            return success;
          },
          log: (violation) => console.warn("[csp]", JSON.stringify(violation)),
        }),
    },
  },
});
