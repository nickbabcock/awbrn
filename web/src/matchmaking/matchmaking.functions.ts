import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import { actorMiddleware } from "#/auth/permission.middleware.ts";
import { sessionMiddleware } from "#/auth/session.middleware.ts";
import { matchIdSchema } from "#/matches/match_id.ts";
import { rankedConfirmationRequestSchema, rankedPoolSchema } from "#/matches/schemas.ts";
import { rateLimitBindings, requireFnRateLimit } from "#/rate_limit.ts";
import { DEFAULT_MAX_ACTIVE_MATCHES, HARD_MAX_ACTIVE_MATCHES } from "./matchmaking.ts";
import { listSeeks, startSeek, stopSeek, updateRankedConfirmation } from "./matchmaking.server.ts";
import { rankedOverview, rankedStandings } from "./ranked_overview.server.ts";

const seekRequestSchema = z.object({
  pool: rankedPoolSchema,
  maxActiveMatches: z
    .number()
    .int()
    .min(1)
    .max(HARD_MAX_ACTIVE_MATCHES)
    .default(DEFAULT_MAX_ACTIVE_MATCHES),
});

export const listRankedSeeksFn = createServerFn({ method: "GET" })
  .middleware([sessionMiddleware])
  .handler(async ({ context }) => {
    if (!context.session) throw new Response("Unauthorized", { status: 401 });
    return listSeeks(context.session.user.id);
  });

export const startRankedSeekFn = createServerFn({ method: "POST" })
  .middleware([actorMiddleware])
  .validator(seekRequestSchema)
  .handler(async ({ data, context }) => {
    await requireFnRateLimit(
      rateLimitBindings().LOBBY_WRITE_RATE_LIMITER,
      `seek:user:${context.actor.userId}`,
    );
    return startSeek(context.actor.userId, data.pool, data.maxActiveMatches);
  });

export const stopRankedSeekFn = createServerFn({ method: "POST" })
  .middleware([actorMiddleware])
  .validator(z.object({ pool: rankedPoolSchema }))
  .handler(async ({ data, context }) => {
    await stopSeek(context.actor.userId, data.pool);
    return { stopped: true };
  });

export const updateRankedConfirmationFn = createServerFn({ method: "POST" })
  .middleware([actorMiddleware])
  .validator(z.object({ matchId: matchIdSchema, action: rankedConfirmationRequestSchema }))
  .handler(async ({ data, context }) => {
    await updateRankedConfirmation(data.matchId, context.actor.userId, data.action);
    return { updated: true };
  });

export const rankedOverviewFn = createServerFn({ method: "GET" })
  .middleware([sessionMiddleware])
  .handler(async ({ context }) => {
    if (!context.session) throw new Response("Unauthorized", { status: 401 });
    return rankedOverview(context.session.user.id);
  });

export const rankedStandingsFn = createServerFn({ method: "GET" })
  .middleware([sessionMiddleware])
  .validator(z.object({ pool: rankedPoolSchema }))
  .handler(async ({ data, context }) => {
    return rankedStandings(data.pool, context.session?.user.id ?? null);
  });
