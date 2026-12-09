import handler, { createServerEntry } from "@tanstack/react-start/server-entry";
import { MatchDurableObject } from "#/matches/match_durable_object.ts";
import { AwbwGatewayDurableObject } from "#/awbw/awbw_gateway.ts";
import { MatchmakerDurableObject } from "#/matchmaking/matchmaker_durable_object.ts";
import { PlayerDurableObject } from "#/players/player_durable_object.ts";
import { RatingsDurableObject } from "#/matchmaking/ratings_durable_object.ts";
import { forwardMatchSocket } from "#/matches/match_socket.ts";
import { forwardPlayerSocket } from "#/players/player_socket.ts";
import { deleteExpiredAuthRows } from "#/auth/expired_rows.server.ts";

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

const entry = createServerEntry({
  async fetch(request) {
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

    return handler.fetch(request);
  },
});

// Awaited, so a failed delete marks the cron run as failed.
const scheduled: ExportedHandlerScheduledHandler<CloudflareBindings> = async () => {
  await deleteExpiredAuthRows();
};

// The worker answers requests through Start, and the cron trigger in
// wrangler.jsonc through `scheduled`.
export default { fetch: entry.fetch, scheduled };
