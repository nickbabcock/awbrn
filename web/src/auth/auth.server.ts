import { betterAuth } from "better-auth/minimal";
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
