import { APIError, createAuthMiddleware, getAuthoritativeSessionFromCtx } from "better-auth/api";
import type { BetterAuthPlugin } from "better-auth/types";
import { outranks } from "./access.ts";

/** What a hook's matcher is handed: the endpoint's context before it runs. */
type HookContext = Parameters<
  NonNullable<NonNullable<BetterAuthPlugin["hooks"]>["before"]>[number]["matcher"]
>[0];

function isAdminPath(context: HookContext): boolean {
  return context.path?.startsWith("/admin/") === true;
}

/** The user an admin endpoint acts on, when it names one. */
function targetUserId(context: HookContext): string | undefined {
  const body: unknown = context.body;
  if (body && typeof body === "object" && "userId" in body && typeof body.userId === "string") {
    return body.userId;
  }
  const query: unknown = context.query;
  if (context.path === "/admin/get-user" && query && typeof query === "object" && "id" in query) {
    return typeof query.id === "string" ? query.id : undefined;
  }
  return undefined;
}

/**
 * Keeps the admin plugin, `/api/auth/admin/*`, to the server and to the staff
 * order.
 *
 * Staff act through our server functions, which want a reason and write the
 * moderation log. The plugin's endpoints do neither, and several of them
 * (listing users and their sessions, impersonating, setting a password,
 * removing a user) have no server function at all. So a call that came over
 * HTTP, which carries `request`, is refused whoever makes it. The server
 * functions call `auth.api.*` with headers alone and still get through. The
 * check reads the path the router matched, so no spelling of the URL gets
 * around it.
 *
 * What does get through acts only on a user the caller outranks. Both roles
 * are read from the database, not the cached session. The server functions
 * check this first so that they answer with a plain status; this is the floor
 * under them and under any server code that reaches the plugin later.
 */
export const adminGuard = {
  id: "admin-guard",
  hooks: {
    before: [
      {
        matcher: (context) => isAdminPath(context) && context.request !== undefined,
        handler: createAuthMiddleware(async () => {
          throw APIError.fromStatus("FORBIDDEN");
        }),
      },
      {
        matcher: (context) => isAdminPath(context) && targetUserId(context) !== undefined,
        handler: createAuthMiddleware(async (context) => {
          const session = await getAuthoritativeSessionFromCtx(context);
          // Without a session the endpoint refuses on its own.
          if (!session) return;
          const users = context.context.internalAdapter;
          const [actor, target] = await Promise.all([
            users.findUserById(session.user.id),
            users.findUserById(targetUserId(context)!),
          ]);
          if (!actor) throw APIError.fromStatus("FORBIDDEN");
          // A target who is not there is the endpoint's to report.
          if (!target) return;
          const actorRole = (actor as { role?: string | null }).role;
          const targetRole = (target as { role?: string | null }).role;
          if (!outranks(actorRole, targetRole)) throw APIError.fromStatus("FORBIDDEN");
        }),
      },
    ],
  },
} satisfies BetterAuthPlugin;
