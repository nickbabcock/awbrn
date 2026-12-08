import { createFileRoute } from "@tanstack/react-router";
import { getAuth } from "#/auth/auth.server.ts";
import { limitAuthRequest } from "#/auth/auth_rate_limit.server.ts";

export const Route = createFileRoute("/api/auth/$")({
  server: {
    handlers: {
      GET: ({ request }) => getAuth().handler(request),
      POST: async ({ request }) => (await limitAuthRequest(request)) ?? getAuth().handler(request),
    },
  },
});
