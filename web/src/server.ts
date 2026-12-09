import handler, { createServerEntry } from "@tanstack/react-start/server-entry";
import { MatchDurableObject } from "#/matches/match_durable_object.ts";
import { AwbwGatewayDurableObject } from "#/awbw/awbw_gateway.ts";
import { MatchmakerDurableObject } from "#/matchmaking/matchmaker_durable_object.ts";
import { PlayerDurableObject } from "#/players/player_durable_object.ts";
import { RatingsDurableObject } from "#/matchmaking/ratings_durable_object.ts";
import { forwardMatchSocket } from "#/matches/match_socket.ts";
import { forwardPlayerSocket } from "#/players/player_socket.ts";
import { createCspNonce, withSecurityHeaders } from "#/security_headers.ts";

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

    if (
      PLAYER_WEBSOCKET_PATTERN.test(request.url) &&
      request.headers.get("Upgrade") === "websocket"
    ) {
      return forwardPlayerSocket(request);
    }

    const websocketMatch = MATCH_WEBSOCKET_PATTERN.exec(request.url);
    if (websocketMatch && request.headers.get("Upgrade") === "websocket") {
      return forwardMatchSocket(request, websocketMatch.pathname.groups.matchId);
    }

    return handler.fetch(request, opts);
  },
});

/**
 * Every response the worker answers carries the site's headers. A page's
 * inline scripts carry a nonce made here, which its content policy names.
 */
export default createServerEntry({
  async fetch(request) {
    const cspNonce = createCspNonce();
    // Start's request context has a place for a nonce; the router reads it
    // from there (src/router.tsx).
    const response = await routes.fetch(request, { context: { nonce: cspNonce } });
    return withSecurityHeaders(request, response, cspNonce);
  },
});
