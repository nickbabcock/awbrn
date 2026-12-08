import { env } from "cloudflare:workers";

/**
 * How long a refused client is told to wait. Each limiter below counts over a
 * 60 second window, the longest Cloudflare's rate limiting offers.
 */
const RETRY_AFTER_SECONDS = 60;

/**
 * The paths, under /api/auth, that check a password or change what one
 * guards, and so are worth guessing against with a session already in hand.
 */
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
 * Refuse an auth request whose client has run out of tries, or return null to
 * let better-auth answer it.
 *
 * better-auth has a limiter of its own, but it keeps its counts in each
 * isolate's memory, so on Workers it limits nobody (it is turned off in
 * auth.server.ts). These are Cloudflare's, counted per location:
 *
 * - Signing in is limited per network and, separately, per account, so that
 *   guesses spread over many addresses still reach one account slowly. The
 *   account limit lets anyone hold an account's sign-in back for as long as
 *   they keep guessing at it, which is the price of the slower guessing.
 * - Signing up is limited per network, since accounts are free and every
 *   other limit on the site is per account.
 * - The endpoints that check a password a signed-in client already has a
 *   session for share a limit per network.
 */
export async function limitAuthRequest(request: Request): Promise<Response | null> {
  if (request.method !== "POST") return null;

  const path = authPath(request.url);
  if (path === null) return null;

  const network = clientNetworkKey(request);

  if (path.startsWith("/sign-in/")) {
    if (!(await allowed(env.AUTH_SIGN_IN_RATE_LIMITER, `sign-in:${network}`))) return refused();
    const account = await accountKey(request);
    if (account && !(await allowed(env.AUTH_ACCOUNT_RATE_LIMITER, account))) return refused();
    return null;
  }

  if (path.startsWith("/sign-up/")) {
    return (await allowed(env.AUTH_SIGN_UP_RATE_LIMITER, `sign-up:${network}`)) ? null : refused();
  }

  if (SENSITIVE_PATHS.has(path)) {
    return (await allowed(env.AUTH_SENSITIVE_RATE_LIMITER, `sensitive:${network}`))
      ? null
      : refused();
  }

  return null;
}

/**
 * The network a request came from, as Cloudflare saw it.
 *
 * `CF-Connecting-IP` is set by Cloudflare and cannot be supplied by a client,
 * unlike `X-Forwarded-For`. An IPv6 client is counted by its /64, since a
 * single connection is usually handed a whole /64 and could otherwise take a
 * fresh address for every try.
 */
export function clientNetworkKey(request: Request): string {
  const address = request.headers.get("CF-Connecting-IP")?.trim().toLowerCase();
  if (!address) return "ip:unknown";
  if (!address.includes(":")) return `ip:${address}`;

  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(address);
  if (mapped) return `ip:${mapped[1]}`;

  const prefix = ipv6Prefix64(address);
  return prefix ? `ip6:${prefix}::/64` : `ip6:${address}`;
}

/** The first four groups of an IPv6 address, written without leading zeros. */
function ipv6Prefix64(address: string): string | null {
  const halves = address.split("::");
  if (halves.length > 2) return null;

  const head = halves[0] ? halves[0].split(":") : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  // A trailing embedded IPv4 address stands for two groups.
  const width = (groups: string[]) =>
    groups.reduce((sum, group) => sum + (group.includes(".") ? 2 : 1), 0);
  const missing = 8 - width(head) - width(tail);
  if (halves.length === 1 ? missing !== 0 : missing < 1) return null;

  const groups = [...head, ...Array<string>(missing).fill("0"), ...tail].slice(0, 4);
  if (groups.some((group) => !/^[0-9a-f]{1,4}$/.test(group))) return null;
  return groups.map((group) => Number.parseInt(group, 16).toString(16)).join(":");
}

/**
 * The path under /api/auth, read loosely: decoded, lowercased and with
 * repeated or trailing slashes dropped. better-auth matches paths exactly, so
 * every request it would route to an endpoint reads here as that endpoint.
 */
function authPath(url: string): string | null {
  let pathname = new URL(url).pathname;
  try {
    pathname = decodeURIComponent(pathname);
  } catch {
    // better-auth routes nothing that does not decode either.
  }
  pathname = pathname
    .toLowerCase()
    .replace(/\/{2,}/g, "/")
    .replace(/\/+$/, "");
  const base = "/api/auth";
  return pathname.startsWith(`${base}/`) ? pathname.slice(base.length) : null;
}

/**
 * The account a sign-in names, as a hash of its email, so the limiter is
 * never handed an address. better-auth lowercases an email before it looks
 * the account up, and this folds every spelling it would treat as one.
 */
async function accountKey(request: Request): Promise<string | null> {
  let email: unknown;
  try {
    email = ((await request.clone().json()) as { email?: unknown } | null)?.email;
  } catch {
    return null;
  }
  // better-auth refuses a body without a string email before it checks a
  // password, so a request this cannot read guesses nothing.
  if (typeof email !== "string") return null;

  const normalized = email.normalize("NFC").trim().toLowerCase();
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(normalized));
  const hex = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0"));
  return `account:${hex.join("")}`;
}

async function allowed(limiter: RateLimit, key: string): Promise<boolean> {
  const { success } = await limiter.limit({ key });
  return success;
}

/** A refusal shaped like better-auth's own errors, which the auth page reads. */
function refused(): Response {
  return Response.json(
    { code: "TOO_MANY_REQUESTS", message: "Too many tries. Wait a minute and try again." },
    { status: 429, headers: { "Retry-After": String(RETRY_AFTER_SECONDS) } },
  );
}
