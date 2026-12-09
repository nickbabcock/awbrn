import { APIError, createAuthMiddleware, isAPIError } from "better-auth/api";
import type { BetterAuthPlugin } from "better-auth/types";
import { toClientSession, type Session } from "./session.ts";

/** What a hook's matcher is handed: the endpoint's context before it runs. */
type HookContext = Parameters<
  NonNullable<NonNullable<BetterAuthPlugin["hooks"]>["after"]>[number]["matcher"]
>[0];

/**
 * Whether the call came in over HTTP. better-auth's router hands each endpoint
 * the `request` it answers. Server code calls `auth.api.*` with `headers`
 * alone, so it carries none and still gets the whole answer.
 */
function overHttp(context: HookContext): boolean {
  return context.request !== undefined;
}

/**
 * Endpoints that answer with the user's session records and that no page
 * calls. `/list-sessions` lists every signed-in device's token, IP address and
 * user agent. `/update-session` answers with the session, token included.
 */
const SERVER_ONLY = new Set(["/list-sessions", "/update-session"]);

/**
 * Endpoints that answer with a session token in the body as well as in the
 * cookie: sign-in and sign-up, which the sign-in page calls, and a password
 * change that signs the other devices out.
 */
const TOKEN_ANSWERS = new Set(["/sign-in/email", "/sign-up/email", "/change-password"]);

/** Drops `token` from an answer that carries one. */
const withholdToken = createAuthMiddleware(async (ctx) => {
  const returned: unknown = ctx.context.returned;
  if (typeof returned !== "object" || returned === null || isAPIError(returned)) return;
  if (!("token" in returned)) return;
  const body: Record<string, unknown> = { ...returned };
  delete body.token;
  return ctx.json(body);
});

/**
 * Narrows `/get-session` to the session pages get from `getSessionFn`. Errors
 * pass through. Anything else that is not a session is answered as signed out,
 * so a shape better-auth changes later can't carry fields past this.
 */
const narrowSession = createAuthMiddleware(async (ctx) => {
  const returned: unknown = ctx.context.returned;
  if (isAPIError(returned)) return;
  const session =
    typeof returned === "object" && returned !== null && "user" in returned
      ? (returned as Session)
      : null;
  return ctx.json(toClientSession(session));
});

/**
 * Keeps session records off better-auth's HTTP answers.
 *
 * The session cookie is `HttpOnly` so that scripts on the page can't read it.
 * Several of better-auth's endpoints hand the same token back in JSON, along
 * with the IP address and user agent each session was opened from and the
 * account's email, so a script injected into any page could read them with a
 * `fetch`. The site signs browsers in with the cookie alone (there is no
 * bearer plugin), and pages read the session through `getSessionFn`, so none
 * of that is needed in the browser:
 *
 * - `/get-session` answers with the same id, name and role `getSessionFn`
 *   gives pages.
 * - `/list-sessions` and `/update-session` are refused. No page calls them; an
 *   account page that lists devices should go through a server function that
 *   picks its fields.
 * - Sign-in, sign-up and password-change answers lose `token`.
 *
 * Only calls that came over HTTP are touched. Server code, including
 * `getRequestSession`, reads the same endpoints through `auth.api.*` and
 * still gets everything. better-auth's own middleware reads the session by
 * calling the endpoint directly, which runs no hooks, so it is unaffected too.
 * The checks read the path the router matched, so no spelling of the URL gets
 * around them.
 */
export const sessionGuard = {
  id: "session-guard",
  hooks: {
    before: [
      {
        matcher: (context) => overHttp(context) && SERVER_ONLY.has(context.path ?? ""),
        handler: createAuthMiddleware(async () => {
          throw APIError.fromStatus("FORBIDDEN");
        }),
      },
    ],
    after: [
      {
        matcher: (context) => overHttp(context) && context.path === "/get-session",
        handler: narrowSession,
      },
      {
        matcher: (context) => overHttp(context) && TOKEN_ANSWERS.has(context.path ?? ""),
        handler: withholdToken,
      },
    ],
  },
} satisfies BetterAuthPlugin;
