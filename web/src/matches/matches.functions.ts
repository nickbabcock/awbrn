import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import { sessionMiddleware } from "#/auth/session.middleware.ts";
import {
  actorMiddleware,
  optionalActorMiddleware,
  requirePermission,
} from "#/auth/permission.middleware.ts";
import { getFactionById } from "#/factions.ts";
import { matchIdSchema } from "./match_id.ts";
import {
  closeLobby,
  closeLobbyRefusal,
  countMatchesAwaitingViewer,
  createMatch,
  listMatches,
  listCompletedMatches,
  listMyMatches,
  mutateMatch,
  readMatchPage,
  voidMatch,
} from "./matches.server";
import {
  matchBrowseRequestSchema,
  matchCloseRequestSchema,
  matchCreateRequestSchema,
  matchHistoryRequestSchema,
  matchMutationRequestSchema,
  matchVoidRequestSchema,
} from "./schemas";
import { rateLimitBindings, requireFnRateLimit } from "#/rate_limit.ts";
import { resultError, UserFacingError } from "#/user_facing_error.ts";
import { refusingReasons } from "#/moderation/schemas.ts";

export const listMatchesFn = createServerFn({ method: "GET" })
  .validator(matchBrowseRequestSchema)
  .handler(async ({ data }) => {
    const result = await listMatches(data);
    if (!result.ok) throw resultError(result.error);
    return { ...result.value, loadedAt: new Date().toISOString() };
  });

export const listMyMatchesFn = createServerFn({ method: "GET" })
  .middleware([sessionMiddleware])
  .handler(async ({ context }) => {
    if (!context.session) throw new Response("Unauthorized", { status: 401 });
    const result = await listMyMatches(context.session.user.id);
    if (!result.ok) throw resultError(result.error);
    return result.value;
  });

/** The count the nav badge reads: how many matches are waiting on the viewer. */
export const matchesAwaitingViewerFn = createServerFn({ method: "GET" })
  .middleware([sessionMiddleware])
  .handler(async ({ context }) => {
    if (!context.session) throw new Response("Unauthorized", { status: 401 });
    const result = await countMatchesAwaitingViewer(context.session.user.id);
    if (!result.ok) throw resultError(result.error);
    return result.value;
  });

export const listMyCompletedMatchesFn = createServerFn({ method: "GET" })
  .middleware([sessionMiddleware])
  .validator(matchHistoryRequestSchema)
  .handler(async ({ data, context }) => {
    if (!context.session) throw new Response("Unauthorized", { status: 401 });
    const result = await listCompletedMatches(context.session.user.id, data, {
      includePrivate: true,
    });
    if (!result.ok) throw resultError(result.error);
    return result.value;
  });

/**
 * Both middlewares run because they answer different questions. The session
 * says who the viewer is, which is what decides whether they hold a seat.
 * The actor says what they may do, and is null for a banned account: a ban
 * takes away what a role granted without taking away who they are.
 */
export const getMatchFn = createServerFn({ method: "GET" })
  .middleware([sessionMiddleware, optionalActorMiddleware])
  .validator(z.object({ matchId: matchIdSchema, joinSlug: z.string().nullish() }))
  .handler(async ({ data, context }) => {
    return readMatchPage(
      data.matchId,
      context.session?.user.id ?? null,
      data.joinSlug ?? null,
      context.actor,
    );
  });

export const createMatchFn = createServerFn({ method: "POST" })
  .middleware([sessionMiddleware, actorMiddleware])
  .validator(matchCreateRequestSchema)
  .handler(async ({ data, context }) => {
    if (!context.session) throw new UserFacingError("you must be signed in to create a match");
    await requireFnRateLimit(
      rateLimitBindings().CREATE_MATCH_RATE_LIMITER,
      `user:${context.session.user.id}`,
    );
    const result = await createMatch(data, {
      id: context.actor.userId,
      name: context.session.user.name,
    });
    if (!result.ok) throw resultError(result.error);
    return result.value;
  });

/**
 * The session names who is acting, with the name their seat is shown by. The
 * actor is what lets them act at all: it is read past the session cookie's
 * cache, so a ban or a signed-out session stops a lobby change at once.
 */
export const mutateMatchFn = createServerFn({ method: "POST" })
  .middleware([sessionMiddleware, actorMiddleware])
  .validator(z.object({ matchId: matchIdSchema, action: matchMutationRequestSchema }))
  .handler(async ({ data, context }) => {
    if (!context.session) throw new UserFacingError("you must be signed in to update a lobby");
    const viewer = { id: context.actor.userId, name: context.session.user.name };
    await Promise.all([
      requireFnRateLimit(rateLimitBindings().LOBBY_WRITE_RATE_LIMITER, `user:${viewer.id}`),
      requireFnRateLimit(
        rateLimitBindings().LOBBY_WRITE_RATE_LIMITER,
        `match:${data.matchId}:user:${viewer.id}`,
      ),
    ]);

    const { action } = data;
    if (action.action === "updateParticipant") {
      if (
        action.factionId === undefined &&
        action.coId === undefined &&
        action.ready === undefined
      ) {
        throw new UserFacingError("no participant changes were provided");
      }
    }
    if (
      (action.action === "join" || action.action === "updateParticipant") &&
      action.factionId !== undefined &&
      getFactionById(action.factionId) === null
    ) {
      throw new UserFacingError("factionId must reference a valid faction");
    }

    // The actor was read for the middleware already, so masking a lobby
    // closed in the meantime reads it from there.
    const { actor } = context;
    const result = await mutateMatch(data.matchId, viewer, action, async () => actor);
    if (!result.ok) throw resultError(result.error);
    return result.value;
  });

/**
 * Mark a match as not counting.
 *
 * There is no owner branch here on purpose: a player who could void the
 * match they lost would hold a way out of every loss, so this is a moderator
 * act and nothing else.
 */
export const voidMatchFn = createServerFn({ method: "POST" })
  .middleware([requirePermission({ match: ["void"] })])
  .validator(refusingReasons(matchVoidRequestSchema))
  .handler(async ({ data, context }) => {
    const result = await voidMatch({
      matchId: data.matchId,
      publicReason: data.publicReason,
      reason: data.reason,
      actor: context.actor,
    });
    if (!result.ok) throw resultError(result.error);
    return result.value;
  });

/**
 * Close an open lobby, for a name that should not be on the public list.
 *
 * `match:void` is the moderator's power over somebody else's match, and
 * closing a lobby before anyone has played is the lesser use of it.
 */
export const closeLobbyFn = createServerFn({ method: "POST" })
  .middleware([requirePermission({ match: ["void"] })])
  .validator(refusingReasons(matchCloseRequestSchema))
  .handler(async ({ data, context }) => {
    const result = await closeLobby({
      matchId: data.matchId,
      reason: data.reason,
      actor: context.actor,
    });
    if (!result.ok) throw closeLobbyRefusal(result.error);
    return result.value;
  });
