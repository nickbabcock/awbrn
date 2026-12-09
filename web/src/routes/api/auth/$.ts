import { createFileRoute } from "@tanstack/react-router";
import { getAuth } from "#/auth/auth.server.ts";
import { limitAuthRequest } from "#/auth/auth_rate_limit.server.ts";

export const Route = createFileRoute("/api/auth/$")({
  server: {
    handlers: {
      GET: ({ request }) => getAuth().handler(request),
      POST: async ({ request }) => {
        // Auth is made first, so a deploy that fails its production check
        // refuses every call before the limiters key anything by its secret.
        const auth = getAuth();
        return (await limitAuthRequest(request)) ?? auth.handler(request);
      },
    },
  },
});
