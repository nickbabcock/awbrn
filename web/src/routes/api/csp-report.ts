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
          // One object per line, so Workers Logs indexes its fields.
          log: (violation) => console.warn({ event: "csp.violation", ...violation }),
        }),
    },
  },
});
