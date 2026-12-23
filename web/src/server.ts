import handler, { createServerEntry } from "@tanstack/react-start/server-entry";
import { env } from "cloudflare:workers";
import { BUILD_ID } from "#/build_id.ts";
import { MatchDurableObject } from "#/matches/match_durable_object.ts";
import { AwbwGatewayDurableObject } from "#/awbw/awbw_gateway.ts";
import { MatchmakerDurableObject } from "#/matchmaking/matchmaker_durable_object.ts";
import { PlayerDurableObject } from "#/players/player_durable_object.ts";
import { RatingsDurableObject } from "#/matchmaking/ratings_durable_object.ts";
import { forwardMatchSocket } from "#/matches/match_socket.ts";
import { forwardPlayerSocket } from "#/players/player_socket.ts";
import { deleteExpiredAuthRows } from "#/auth/expired_rows.server.ts";
import { limitRequestBody } from "#/request_body_limit.ts";
import { createCspNonce, withSecurityHeaders } from "#/security_headers.ts";
import { crossSiteUpgrade } from "#/sockets/socket_limits.ts";

export {
  AwbwGatewayDurableObject,
  MatchDurableObject,
  MatchmakerDurableObject,
  PlayerDurableObject,
  RatingsDurableObject,
};

const MATCH_WEBSOCKET_PATTERN = new URLPattern({
  pathname: "/api/matches/:matchId/ws",
});

/** The one socket a signed-in player holds wherever they are on the site. */
const PLAYER_WEBSOCKET_PATTERN = new URLPattern({
  pathname: "/api/player/ws",
});

const routes = createServerEntry({
  async fetch(request, opts) {
    // Answered first: an uptime check needs no session, seeding or router.
    if (new URL(request.url).pathname === "/api/health") {
      return Response.json(
        { status: "ok", build: BUILD_ID },
        { headers: { "Cache-Control": "no-store" } },
      );
    }

    // A local database starts with no maps and nobody to be, so development
    // fills the catalog and the cast before it answers. The branch is dropped
    // from a production build.
    if (import.meta.env.DEV) {
      const { seedDevAccounts } = await import("#/auth/dev_seed.server.ts");
      const { attributeDevMaps, seedDevMaps } = await import("#/maps/dev_seed.server.ts");
      const { seedDevRankedSeeks } = await import("#/matchmaking/dev_seed.server.ts");
      const [accounts] = await Promise.all([seedDevAccounts(), seedDevMaps()]);
      await attributeDevMaps(accounts);
      await seedDevRankedSeeks(accounts);
    }

    if (request.headers.get("Upgrade") === "websocket") {
      const refused = crossSiteUpgrade(request, env.AUTH_URL, import.meta.env.DEV);
      if (refused !== null) return refused;

      if (PLAYER_WEBSOCKET_PATTERN.test(request.url)) return forwardPlayerSocket(request);

      const match = MATCH_WEBSOCKET_PATTERN.exec(request.url);
      if (match) return forwardMatchSocket(request, match.pathname.groups.matchId);
    }

    const bounded = await limitRequestBody(request);
    if (bounded instanceof Response) return bounded;
    return handler.fetch(bounded, opts);
  },
});

/**
 * Every response the worker answers carries the site's headers. This is not an
 * entry of Start's, which would answer a malformed address itself, without them.
 */
const site = {
  async fetch(request: Request): Promise<Response> {
    const cspNonce = createCspNonce();
    // src/router.tsx reads the nonce from this context.
    const response = await routes.fetch(request, { context: { nonce: cspNonce } });
    return withSecurityHeaders(request, response, cspNonce);
  },
};

// Awaited, so a failed delete marks the cron run as failed.
const scheduled: ExportedHandlerScheduledHandler<CloudflareBindings> = async () => {
  await deleteExpiredAuthRows();
};

export default { fetch: site.fetch, scheduled };
