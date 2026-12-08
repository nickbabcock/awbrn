import { betterAuth } from "better-auth/minimal";
import { createAuthMiddleware } from "better-auth/api";
import { admin } from "better-auth/plugins/admin";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { tanstackStartCookies } from "better-auth/tanstack-start";
import type { Auth, BetterAuthOptions } from "better-auth/types";
import { env } from "cloudflare:workers";
import { drizzle } from "drizzle-orm/d1";
import * as schema from "#/db/global.ts";
import { ac, ADMIN_ROLES, DEFAULT_ROLE, ROLES } from "./access.ts";
import { toClientSession, type ClientSession, type Session } from "./session";

let _auth: Auth<BetterAuthOptions> | undefined;

/**
 * The answers that put a fresh session's token in the body: sign-in and
 * sign-up, which the sign-in page reads, and a password change that revokes
 * the other sessions.
 *
 * Not every route that returns a token is here. `get-session`,
 * `update-session`, `list-sessions` and the admin plugin's impersonation
 * routes return session rows, and the server's own `getRequestSession` goes
 * through `get-session`, so those need a filter that only touches browser
 * requests. That is a follow-up.
 */
const TOKEN_ANSWERS = new Set(["/sign-in/email", "/sign-up/email", "/change-password"]);

/**
 * Drops the session token from those answers.
 *
 * better-auth sets the session cookie and also puts the token in the JSON
 * body, for clients that send it back as a bearer token. This site has no
 * bearer plugin and signs every request in with the cookie, so the body's
 * copy only gives page code, and anything injected into it, a value the
 * `HttpOnly` cookie exists to keep from scripts.
 *
 * Hooks run for server calls too, so `getAuth().api.signInEmail(...)` and
 * `signUpEmail(...)` return no token either, although better-auth's types
 * still say `token: string`. Server code that needs the session reads it
 * from the cookie (`returnHeaders: true`) or creates it through
 * `internalAdapter`.
 */
const withholdSessionToken = createAuthMiddleware(async (ctx) => {
  if (!TOKEN_ANSWERS.has(ctx.path)) return;
  const returned: unknown = ctx.context.returned;
  if (typeof returned !== "object" || returned === null || !("token" in returned)) return;
  const body: Record<string, unknown> = { ...returned };
  delete body.token;
  return ctx.json(body);
});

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
  hooks: {
    after: withholdSessionToken,
  },
  plugins: [
    admin({
      ac,
      roles: ROLES,
      defaultRole: DEFAULT_ROLE,
      adminRoles: ADMIN_ROLES,
    }),
    tanstackStartCookies(),
  ],
};

export function getAuth(): Auth<BetterAuthOptions> {
  return (_auth ??= betterAuth(authOptions));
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
