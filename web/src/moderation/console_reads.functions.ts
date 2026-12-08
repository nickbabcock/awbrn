import { createServerFn } from "@tanstack/react-start";
import { requirePermission } from "#/auth/permission.middleware.ts";
import { MODERATION_CONSOLE_PERMISSIONS } from "./console_access.ts";
import { readMatchPlayers, readPlayerRecord } from "./console_reads.server.ts";
import { moderationMatchRequestSchema, moderationPlayerRequestSchema } from "./schemas.ts";

/** The acts on a player, their maps and their lobbies, for the console. */
export const getPlayerRecordFn = createServerFn({ method: "GET" })
  .middleware([requirePermission(MODERATION_CONSOLE_PERMISSIONS)])
  .validator(moderationPlayerRequestSchema)
  .handler(async ({ data, context }) => ({
    actions: await readPlayerRecord(context.actor, data.userId),
  }));

/** The people in a match, so a pasted match link leads to them. */
export const getMatchPlayersFn = createServerFn({ method: "GET" })
  .middleware([requirePermission(MODERATION_CONSOLE_PERMISSIONS)])
  .validator(moderationMatchRequestSchema)
  .handler(async ({ data, context }) => {
    const match = await readMatchPlayers(context.actor, data.matchId);
    if (!match) throw new Response("Match not found", { status: 404 });
    return match;
  });
