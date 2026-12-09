import { betterAuth } from "better-auth/minimal";
import { APIError, createAuthMiddleware } from "better-auth/api";
import { admin } from "better-auth/plugins/admin";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { tanstackStartCookies } from "better-auth/tanstack-start";
import type { Auth, BetterAuthOptions } from "better-auth/types";
import { env } from "cloudflare:workers";
import { drizzle } from "drizzle-orm/d1";
import * as schema from "#/db/global.ts";
import { ac, ADMIN_ROLES, DEFAULT_ROLE, ROLES } from "./access.ts";
import { adminGuard } from "./admin_guard.ts";
import { checkAuthDeployment } from "./deployment.ts";
import { sessionGuard } from "./session_guard.ts";
import { toClientSession, type ClientSession, type Session } from "./session";

let _auth: Auth<BetterAuthOptions> | undefined;

/**
 * The plugin's endpoints that write with no more than the cached session.
 * The rest either only read, or ask for a fresh session themselves.
 */
const CACHED_SESSION_WRITES = new Set(["/update-user"]);

const authOptions: BetterAuthOptions = {
  baseURL: env.AUTH_URL,
  secret: env.AUTH_SECRET,
  database: drizzleAdapter(drizzle(env.DB, { schema }), {
    provider: "sqlite",
  }),
  emailAndPassword: { enabled: true },
  session: {
    cookieCache: {
      enabled: true,
      maxAge: 60 * 5,
    },
  },
  advanced: {
    cookiePrefix: "awbrn",
  },
  // A ban and the end of a session are carried out from the rows they write,
  // so every path that bans or signs out does the same thing: the plugin's
  // own endpoints as well as the moderation functions. Imported when used,
  // because carrying a ban out reaches the matches, which reach back here.
  //
  // Neither hook may throw. The plugin bans by writing the user and then
  // revoking the sessions, so a throw from the first would leave a banned
  // user signed in, and the sessions are revoked one by one, so a throw from
  // the second would leave the later ones' sockets open.
  databaseHooks: {
    user: {
      update: {
        after: async (user) => {
          if (!user) return;
          try {
            const { withdrawBannedUser } = await import("./ban_enforcement.server.ts");
            await withdrawBannedUser(user);
          } catch (error) {
            console.error("Failed to carry out a ban:", error);
          }
        },
      },
    },
    session: {
      delete: {
        after: async (session) => {
          if (!session) return;
          try {
            const { closeEndedSessionSockets } = await import("./ban_enforcement.server.ts");
            await closeEndedSessionSockets(session);
          } catch (error) {
            console.error("Failed to close an ended session's sockets:", error);
          }
        },
      },
    },
  },
  hooks: {
    // The plugin's own writes that take the session from the cookie's cache.
    // The site's writes read it past the cache, and so are refused at once to
    // a session ended or a user banned; these are made to do the same.
    before: createAuthMiddleware(async (ctx) => {
      if (!CACHED_SESSION_WRITES.has(ctx.path) || !ctx.headers) return;
      const { resolveSignedIn } = await import("./actor.server.ts");
      const signedIn = await resolveSignedIn(
        new Request("https://awbrn.invalid/", { headers: ctx.headers }),
      );
      if (!signedIn) throw new APIError("UNAUTHORIZED");
    }),
  },
  plugins: [
    admin({
      ac,
      roles: ROLES,
      defaultRole: DEFAULT_ROLE,
      adminRoles: ADMIN_ROLES,
    }),
    adminGuard,
    sessionGuard,
    tanstackStartCookies(),
  ],
};

/**
 * The site's auth, made on first use. A production build checks its
 * deployment first and throws on every call until the deploy is fixed.
 */
export function getAuth(): Auth<BetterAuthOptions> {
  return (_auth ??= betterAuth(
    checkAuthDeployment(authOptions, {
      production: !import.meta.env.DEV,
      localPreview: (env as { AUTH_LOCAL_PREVIEW?: string }).AUTH_LOCAL_PREVIEW === "true",
    }),
  ));
}

export async function getRequestSession(request: Request): Promise<Session | null> {
  return getAuth().api.getSession({ headers: request.headers });
}

/** The session behind a request, narrowed to what a page may see. */
export async function readClientSession(request: Request): Promise<ClientSession | null> {
  return toClientSession(await getRequestSession(request));
}

export async function requireRequestSession(request: Request): Promise<Session> {
  const session = await getRequestSession(request);

  if (!session) {
    throw new Response("Unauthorized", { status: 401 });
  }

  return session;
}
