import { createServerFn } from "@tanstack/react-start";
import { getRequest } from "@tanstack/react-start/server";
import { z } from "zod";
import { getAuth } from "#/auth/auth.server.ts";
import { requirePermission } from "#/auth/permission.middleware.ts";
import { userRoleUpdateSchema } from "#/auth/schemas.ts";
import { playerIdSchema } from "#/players/schemas.ts";
import { MODERATION_CONSOLE_PERMISSIONS } from "./console_access.ts";
import {
  findPlayersForModeration,
  listModerationActions,
  logModeration,
  readPlayerForModeration,
  renameUser,
  requireMayGrant,
  requireOutranks,
} from "./moderation.server.ts";
import {
  MODERATION_LOG_PAGE_SIZE,
  type ModerationLogPage,
  moderationLogRequestSchema,
  moderationPlayerLookupSchema,
  moderationPlayerRequestSchema,
  moderationReasonSchema,
  publicModerationReasonSchema,
  refusingReasons,
} from "./schemas.ts";

/**
 * The part of the admin plugin this module calls.
 *
 * `getAuth` is typed against the generic options so that type checking stays
 * cheap, which leaves the plugin's endpoints off the type. They are named
 * here instead, which is narrow enough to notice when the plugin changes.
 */
interface AdminApi {
  setRole(input: { body: { userId: string; role: string }; headers: Headers }): Promise<unknown>;
  banUser(input: {
    body: { userId: string; banReason?: string; banExpiresIn?: number };
    headers: Headers;
  }): Promise<unknown>;
  unbanUser(input: { body: { userId: string }; headers: Headers }): Promise<unknown>;
}

function adminApi(): AdminApi {
  return getAuth().api as unknown as AdminApi;
}

/**
 * Read a page of the log, newest first, narrowed to a subject or to an actor.
 * One row past the page is read to learn whether older rows remain.
 */
export const listModerationActionsFn = createServerFn({ method: "GET" })
  .middleware([requirePermission({ moderation: ["read-log"] })])
  .validator(moderationLogRequestSchema)
  .handler(async ({ data }): Promise<ModerationLogPage> => {
    const limit = data.limit ?? MODERATION_LOG_PAGE_SIZE;
    const rows = await listModerationActions({ ...data, limit: limit + 1 });
    return { actions: rows.slice(0, limit), hasOlder: rows.length > limit };
  });

/** Look a player up by id or by name, for the moderation console. */
export const findPlayersForModerationFn = createServerFn({ method: "GET" })
  .middleware([requirePermission(MODERATION_CONSOLE_PERMISSIONS)])
  .validator(moderationPlayerLookupSchema)
  .handler(async ({ data, context }) => ({
    players: await findPlayersForModeration(context.actor, data.query),
  }));

/** One player, with the maps and open lobbies a moderator may take down. */
export const getPlayerForModerationFn = createServerFn({ method: "GET" })
  .middleware([requirePermission(MODERATION_CONSOLE_PERMISSIONS)])
  .validator(moderationPlayerRequestSchema)
  .handler(async ({ data, context }) => {
    const detail = await readPlayerForModeration(context.actor, data.userId);
    if (!detail) throw new Response("User not found", { status: 404 });
    return detail;
  });

/**
 * Give a user a role.
 *
 * The write goes through the plugin so that the plugin stays the one thing
 * that knows how the column is shaped. The record is written after it: these
 * two are not one transaction, because the write is not ours to batch.
 *
 * The user must stand below the actor, so an admin cannot change another
 * admin's role or their own, and the role given must not stand above the
 * actor's.
 */
export const setUserRoleFn = createServerFn({ method: "POST" })
  .middleware([requirePermission({ user: ["set-role"] })])
  .validator(refusingReasons(userRoleUpdateSchema))
  .handler(async ({ data, context }) => {
    requireMayGrant(context.actor, data.role);
    await requireOutranks(context.actor, data.userId);
    await adminApi().setRole({
      body: { userId: data.userId, role: data.role },
      headers: getRequest().headers,
    });
    await logModeration({
      actor: context.actor,
      action: "user.set-role",
      subjectType: "user",
      subjectId: data.userId,
      reason: data.reason,
      details: { role: data.role },
    });
    return { role: data.role };
  });

/** Ten years. A longer ban is given no end. */
const MAX_BAN_SECONDS = 10 * 365 * 24 * 60 * 60;

export const banUserRequestSchema = z.object({
  userId: playerIdSchema,
  /** What the user is told when they are turned away. */
  publicReason: publicModerationReasonSchema,
  /** Why the moderator acted, for the record. */
  reason: moderationReasonSchema,
  /** Seconds the ban holds. Left out, it does not expire. */
  expiresInSeconds: z.number().int().positive().max(MAX_BAN_SECONDS).optional(),
});

export const banUserFn = createServerFn({ method: "POST" })
  .middleware([requirePermission({ user: ["ban"] })])
  .validator(refusingReasons(banUserRequestSchema))
  .handler(async ({ data, context }) => {
    await requireOutranks(context.actor, data.userId);
    await adminApi().banUser({
      body: {
        userId: data.userId,
        banReason: data.publicReason,
        banExpiresIn: data.expiresInSeconds,
      },
      headers: getRequest().headers,
    });
    await logModeration({
      actor: context.actor,
      action: "user.ban",
      subjectType: "user",
      subjectId: data.userId,
      reason: data.reason,
      details: { publicReason: data.publicReason, expiresInSeconds: data.expiresInSeconds ?? null },
    });
    return { banned: true };
  });

export const unbanUserFn = createServerFn({ method: "POST" })
  .middleware([requirePermission({ user: ["ban"] })])
  .validator(refusingReasons(z.object({ userId: playerIdSchema, reason: moderationReasonSchema })))
  .handler(async ({ data, context }) => {
    await requireOutranks(context.actor, data.userId);
    await adminApi().unbanUser({
      body: { userId: data.userId },
      headers: getRequest().headers,
    });
    await logModeration({
      actor: context.actor,
      action: "user.unban",
      subjectType: "user",
      subjectId: data.userId,
      reason: data.reason,
    });
    return { banned: false };
  });

/** A name that cannot be used comes back as a value, for the sheet to show. */
export const renameUserFn = createServerFn({ method: "POST" })
  .middleware([requirePermission({ user: ["rename"] })])
  .validator(
    refusingReasons(
      z.object({ userId: z.string().min(1), name: z.string(), reason: moderationReasonSchema }),
    ),
  )
  .handler(({ data, context }) => renameUser({ actor: context.actor, ...data }));
