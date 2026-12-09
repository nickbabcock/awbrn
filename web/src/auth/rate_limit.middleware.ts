import { createMiddleware } from "@tanstack/react-start";
import { matchIdSchema } from "#/matches/match_id.ts";
import { rateLimitBindings, requireFnRateLimit } from "#/rate_limit.ts";
import { actorMiddleware } from "./permission.middleware.ts";
import { sessionMiddleware } from "./session.middleware.ts";

/** The limiters a server function can spend from. */
type LimiterName = {
  [K in keyof Cloudflare.Env]: Cloudflare.Env[K] extends RateLimit ? K : never;
}[keyof Cloudflare.Env];

/**
 * The keys one call spends a token from. `data` is the request as it arrived,
 * before the function's validator has read it, so it is checked here before
 * any of it goes into a key.
 */
type LimitKeys = (userId: string, data: unknown) => string[];

async function spend(limiter: LimiterName, keys: string[]): Promise<void> {
  const binding = rateLimitBindings()[limiter];
  await Promise.all(keys.map((key) => requireFnRateLimit(binding, key)));
}

/**
 * Spend a signed-in caller's token before the server function reads the
 * request.
 *
 * A function's own validator runs after every middleware it lists, so a limit
 * taken in the handler is only ever reached by requests that passed
 * validation: a caller could send malformed or oversized requests as fast as
 * they liked. Taking it here counts those too. A caller with no session is
 * left to the handler, which refuses them.
 */
export function sessionRateLimit(limiter: LimiterName, keys: LimitKeys) {
  return createMiddleware({ type: "function" })
    .middleware([sessionMiddleware])
    .server(async ({ next, context, data }) => {
      const userId = context.session?.user.id;
      if (userId !== undefined) await spend(limiter, keys(userId, data));
      return next();
    });
}

/**
 * The same, for a function that resolves the actor. List it after the
 * permission check, so a caller who may not act is turned away before they
 * spend anything.
 */
export function actorRateLimit(limiter: LimiterName, keys: LimitKeys) {
  return createMiddleware({ type: "function" })
    .middleware([actorMiddleware])
    .server(async ({ next, context, data }) => {
      await spend(limiter, keys(context.actor.userId, data));
      return next();
    });
}

/** The caller's own key, which every limit here is counted against. */
export const userKey: LimitKeys = (userId) => [`user:${userId}`];

/**
 * The caller's key, and the caller's key within the match the request names,
 * so one lobby cannot take a caller's whole allowance. A request that names
 * no valid match spends only the first, and the validator refuses it.
 */
export const userAndMatchKeys: LimitKeys = (userId, data) => {
  const matchId = matchIdSchema.safeParse((data as { matchId?: unknown } | null)?.matchId);
  return matchId.success
    ? [`user:${userId}`, `match:${matchId.data}:user:${userId}`]
    : [`user:${userId}`];
};
