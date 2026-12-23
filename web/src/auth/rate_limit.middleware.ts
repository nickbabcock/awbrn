import { createMiddleware } from "@tanstack/react-start";
import { matchIdSchema } from "#/matches/match_id.ts";
import { rateLimitBindings, requireFnRateLimit } from "#/rate_limit.ts";
import { actorMiddleware } from "./permission.middleware.ts";

/** The limiters a server function can spend from. */
type LimiterName = {
  [K in keyof Cloudflare.Env]: Cloudflare.Env[K] extends RateLimit ? K : never;
}[keyof Cloudflare.Env];

/** The keys one call spends a token from. `data` has not been validated yet. */
type LimitKeys = (userId: string, data: unknown) => string[];

async function spend(limiter: LimiterName, keys: string[]): Promise<void> {
  const binding = rateLimitBindings()[limiter];
  await Promise.all(keys.map((key) => requireFnRateLimit(binding, key)));
}

/**
 * Spend an acting caller's token before the request is validated.
 *
 * A server function's validator runs after its middleware, so a limit taken in
 * the handler would never count malformed or oversized requests. List it after
 * the permission check, so a caller who may not act spends nothing.
 */
export function actorRateLimit(limiter: LimiterName, keys: LimitKeys) {
  return createMiddleware({ type: "function" })
    .middleware([actorMiddleware])
    .server(async ({ next, context, data }) => {
      await spend(limiter, keys(context.actor.userId, data));
      return next();
    });
}

export const userKey: LimitKeys = (userId) => [`user:${userId}`];

/** The caller's key, and their key within the match named, if the request names a valid one. */
export const userAndMatchKeys: LimitKeys = (userId, data) => {
  const matchId = matchIdSchema.safeParse((data as { matchId?: unknown } | null)?.matchId);
  return matchId.success
    ? [`user:${userId}`, `match:${matchId.data}:user:${userId}`]
    : [`user:${userId}`];
};
