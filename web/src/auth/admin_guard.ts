import { APIError, createAuthMiddleware, getAuthoritativeSessionFromCtx } from "better-auth/api";
import type { BetterAuthPlugin } from "better-auth/types";
import { mayGrant, outranks } from "./access.ts";

/** What a hook's matcher is handed: the endpoint's context before it runs. */
type HookContext = Parameters<
  NonNullable<NonNullable<BetterAuthPlugin["hooks"]>["before"]>[number]["matcher"]
>[0];

function isAdminPath(context: HookContext): boolean {
  return context.path?.startsWith("/admin/") === true;
}

/** Admin endpoints that act on no one user, so there is no rank to check. */
const UNTARGETED_ADMIN_PATHS: ReadonlySet<string> = new Set([
  "/admin/list-users",
  "/admin/create-user",
  "/admin/has-permission",
  "/admin/stop-impersonating",
]);

/** Thrown with a code of its own, so a test can tell it from the plugin's. */
function refuse(message: string): never {
  throw new APIError("FORBIDDEN", { message, code: "ADMIN_GUARD" });
}

function field(value: unknown, key: string): unknown {
  return value && typeof value === "object" && key in value
    ? (value as Record<string, unknown>)[key]
    : undefined;
}

/** A user id as the endpoints read one: they coerce it to a string. */
function asId(value: unknown): string | undefined {
  return typeof value === "string" || typeof value === "number" ? String(value) : undefined;
}

/**
 * Who an admin endpoint acts on.
 *
 * Most name the user in `body.userId`; `get-user` names them in the query and
 * `revoke-user-session` names a session. `unknown` means a call that should
 * name someone and names nobody this can read, which the guard refuses.
 */
export type AdminTarget =
  | { kind: "none" }
  | { kind: "user"; userId: string }
  | { kind: "session"; token: string }
  | { kind: "unknown" };

export function adminTarget(path: string, body: unknown, query: unknown): AdminTarget {
  if (UNTARGETED_ADMIN_PATHS.has(path)) return { kind: "none" };
  if (path === "/admin/revoke-user-session") {
    const token = field(body, "sessionToken");
    return typeof token === "string" ? { kind: "session", token } : { kind: "unknown" };
  }
  const userId = asId(path === "/admin/get-user" ? field(query, "id") : field(body, "userId"));
  return userId === undefined ? { kind: "unknown" } : { kind: "user", userId };
}

/**
 * The roles an admin endpoint would hand out, as a column would hold them.
 *
 * `set-role` reads `body.role`, `create-user` reads `body.role` and then
 * `body.data.role`, and `update-user` reads `body.data.role`. Undefined when
 * the call gives no role; null when it gives one in a shape this cannot read.
 */
export function grantedRole(path: string, body: unknown): string | null | undefined {
  const data = field(body, "data");
  const role =
    path === "/admin/set-role"
      ? field(body, "role")
      : path === "/admin/create-user"
        ? (field(body, "role") ?? field(data, "role"))
        : path === "/admin/update-user"
          ? field(data, "role")
          : undefined;
  if (role === undefined) return undefined;
  if (typeof role === "string") return role;
  if (Array.isArray(role) && role.every((name) => typeof name === "string")) return role.join(",");
  return null;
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
 * What does get through acts only on a user the caller outranks, and gives
 * no role above the caller's own. Both roles are read from the database, not
 * the cached session. A call whose target or role this cannot read is
 * refused, so an endpoint added by a plugin upgrade is closed until it is
 * listed here. The server functions check rank first so that they answer
 * with a plain status; this is the floor under them and under any server
 * code that reaches the plugin later.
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
        matcher: isAdminPath,
        handler: createAuthMiddleware(async (context) => {
          const path = context.path ?? "";
          const target = adminTarget(path, context.body, context.query);
          if (target.kind === "unknown") refuse("This call names no user the guard can read.");
          const granted = grantedRole(path, context.body);
          if (granted === null) refuse("This call gives a role the guard cannot read.");
          if (target.kind === "none" && granted === undefined) return;

          const session = await getAuthoritativeSessionFromCtx(context);
          // Every endpoint that names a user wants a session today, but one
          // added later may not, and without a caller there is no rank.
          if (!session) refuse("An act on a user, or a grant, needs a caller.");
          const users = context.context.internalAdapter;
          const actor = await users.findUserById(session.user.id);
          if (!actor) refuse("The caller is not there.");
          const actorRole = (actor as { role?: string | null }).role;

          if (granted !== undefined && !mayGrant(actorRole, granted)) {
            refuse("Nobody gives a role above their own.");
          }

          const targetUserId =
            target.kind === "user"
              ? target.userId
              : target.kind === "session"
                ? (await users.findSession(target.token))?.session.userId
                : undefined;
          if (target.kind === "none" || targetUserId === undefined) return;
          const targetUser = await users.findUserById(targetUserId);
          // A target who is not there is the endpoint's to report.
          if (!targetUser) return;
          const targetRole = (targetUser as { role?: string | null }).role;
          if (!outranks(actorRole, targetRole)) refuse("Staff act only on those below them.");
        }),
      },
    ],
  },
} satisfies BetterAuthPlugin;
