import { APIError, createAuthMiddleware } from "better-auth/api";
import type { BetterAuthPlugin } from "better-auth/types";
import { env } from "cloudflare:workers";
import { requestActorKey } from "#/rate_limit.ts";

/** The window of every limiter below: the longest Cloudflare offers. */
const RETRY_AFTER_SECONDS = 60;

/** Paths that check a password or change what one guards, worth trying from a stolen session. */
const SENSITIVE_PATHS = new Set([
  "/change-email",
  "/change-password",
  "/delete-user",
  "/request-password-reset",
  "/reset-password",
  "/send-verification-email",
  "/verify-password",
]);

/**
 * Refuse a call to an auth endpoint whose client has run out of tries.
 *
 * Sign-in is limited per network, per account from one network, and per account
 * from everywhere. The last slows guesses spread over many addresses; the
 * second keeps one network from spending it all and locking the owner out. The
 * second takes an IPv6 network at its /48, since one home line can be handed
 * that many /64s.
 *
 * Cloudflare counts per location, so a guesser in many of them gets more tries.
 */
export async function limitAuthCall(path: string, body: unknown, request: Request): Promise<void> {
  const network = requestActorKey(request);

  if (path.startsWith("/sign-in/")) {
    await spend(env.AUTH_SIGN_IN_RATE_LIMITER, `sign-in:${network}`);
    const account = await accountKey((body as { email?: unknown } | undefined)?.email);
    if (account === null) return;
    const subscriber = requestActorKey(request, 48);
    await spend(env.AUTH_ACCOUNT_NETWORK_RATE_LIMITER, `${account}|${subscriber}`);
    await spend(env.AUTH_ACCOUNT_RATE_LIMITER, account);
  } else if (path.startsWith("/sign-up/")) {
    await spend(env.AUTH_SIGN_UP_RATE_LIMITER, `sign-up:${network}`);
  } else if (SENSITIVE_PATHS.has(path)) {
    await spend(env.AUTH_SENSITIVE_RATE_LIMITER, `sensitive:${network}`);
  }
}

/** Reads the path better-auth matched and the body it parsed. The server's own calls are exempt. */
export const authRateLimit = {
  id: "auth-rate-limit",
  hooks: {
    before: [
      {
        matcher: (context) => context.request !== undefined,
        handler: createAuthMiddleware((context) =>
          limitAuthCall(context.path, context.body, context.request!),
        ),
      },
    ],
  },
} satisfies BetterAuthPlugin;

/**
 * The account an email names, hashed so a key is one length and holds no
 * address. better-auth lowercases an email before it looks the account up.
 */
async function accountKey(email: unknown): Promise<string | null> {
  // better-auth refuses a sign-in without one before it checks a password.
  if (typeof email !== "string") return null;

  const normalized = new TextEncoder().encode(email.trim().toLowerCase());
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", normalized));
  const hex = Array.from(digest, (byte) => byte.toString(16).padStart(2, "0"));
  return `account:${hex.join("")}`;
}

async function spend(limiter: RateLimit, key: string): Promise<void> {
  const { success } = await limiter.limit({ key });
  if (success) return;
  throw new APIError(
    "TOO_MANY_REQUESTS",
    { code: "TOO_MANY_REQUESTS", message: "Too many tries. Wait a minute and try again." },
    { "Retry-After": String(RETRY_AFTER_SECONDS) },
  );
}
