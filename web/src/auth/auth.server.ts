import { betterAuth } from "better-auth/minimal";
import { APIError, createAuthMiddleware } from "better-auth/api";
import { admin } from "better-auth/plugins/admin";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { tanstackStartCookies } from "better-auth/tanstack-start";
import type { Auth, BetterAuthOptions } from "better-auth/types";
import { env } from "cloudflare:workers";
import { drizzle } from "drizzle-orm/d1";
import * as schema from "#/db/global.ts";
import { logFailure } from "#/server_log.ts";
import { ac, ADMIN_ROLES, DEFAULT_ROLE, ROLES } from "./access.ts";
import { adminGuard } from "./admin_guard.ts";
import { authRateLimit } from "./auth_rate_limit.server.ts";
import { checkAuthDeployment } from "./deployment.ts";
import { sessionGuard } from "./session_guard.ts";
import { toClientSession, type ClientSession, type Session } from "./session";

let _auth: Auth<BetterAuthOptions> | undefined;

/**
 * better-auth's endpoints that would write on the cached session alone. Its
 * others only read, or ask for a fresh session themselves.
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
  // better-auth counts in each isolate's memory, which on Workers limits
  // nobody. auth_rate_limit.server.ts counts instead.
  rateLimit: { enabled: false },
  advanced: {
    cookiePrefix: "awbrn",
    // What a session records, in place of X-Forwarded-For, which a client can
    // write. An IPv6 address is kept only to its /64.
    ipAddress: { ipAddressHeaders: ["cf-connecting-ip"] },
  },
  // Hooks on the rows cover every way to ban or sign out. The imports are
  // dynamic because ban_enforcement reaches the matches, which import this.
  //
  // Neither hook may throw: the plugin revokes a banned user's sessions one by
  // one after writing the ban, and a throw would leave the rest signed in.
  databaseHooks: {
    user: {
      update: {
        after: async (user) => {
          if (!user) return;
          try {
            const { withdrawBannedUser } = await import("./ban_enforcement.server.ts");
            await withdrawBannedUser(user);
          } catch (error) {
            logFailure("auth.ban_failed", { userId: user.id }, error);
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
            logFailure("auth.session_close_failed", { userId: session.userId }, error);
          }
        },
      },
    },
  },
  hooks: {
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
    // First, so a refused try does no other work.
    authRateLimit,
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
