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
 * - Signing in is limited three ways: per network, per account from any one
 *   network (5 a minute), and per account from everywhere (15 a minute). The
 *   last slows guesses spread over many addresses. The second keeps one
 *   network from spending the last on its own, so holding an owner's sign-in
 *   back takes three networks guessing together rather than one. For that
 *   second limit an IPv6 network is its /48, not its /64, since one home
 *   line is often handed a /56 or a /48 and could otherwise be three. Cloudflare
 *   counts per location: a guesser spread over many locations gets more
 *   tries, and one in a different location from the owner holds nobody back.
 * - A sign-in must be JSON of at most 8 KiB, the only form the site's client
 *   sends, so that the account it names can always be read.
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
    const body = await readSignIn(request);
    if (body instanceof Response) return body;
    if (!(await allowed(env.AUTH_SIGN_IN_RATE_LIMITER, `sign-in:${network}`))) return refused();
    const account = await accountKey(body.email);
    if (account === null) return null;
    if (!(await allowed(env.AUTH_ACCOUNT_NETWORK_RATE_LIMITER, `${account}|${widen(network)}`))) {
      return refused();
    }
    if (!(await allowed(env.AUTH_ACCOUNT_RATE_LIMITER, account))) return refused();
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

/**
 * An IPv6 network key widened from its /64 to its /48, the most one
 * subscriber is commonly handed. Any other key is returned as it is.
 */
export function widen(network: string): string {
  const prefix = /^ip6:([0-9a-f]+:[0-9a-f]+:[0-9a-f]+):[0-9a-f]+::\/64$/.exec(network);
  return prefix ? `ip6:${prefix[1]}::/48` : network;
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
    // A path that does not decode is read as written.
  }
  pathname = pathname
    .toLowerCase()
    .replace(/\/{2,}/g, "/")
    .replace(/\/+$/, "");
  const base = "/api/auth";
  return pathname.startsWith(`${base}/`) ? pathname.slice(base.length) : null;
}

/**
 * The largest sign-in body read. One holds an email, a password of at most
 * 128 characters and a few small fields.
 */
const MAX_SIGN_IN_BYTES = 8 * 1024;

/**
 * The email a sign-in names, or the refusal of a sign-in this cannot read.
 *
 * better-auth also takes a form-encoded sign-in, which would name an account
 * this did not count, so a sign-in must be JSON. The body is read from a copy,
 * up to a cap, so better-auth still reads the original.
 */
async function readSignIn(request: Request): Promise<{ email: unknown } | Response> {
  const mediaType = request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase();
  if (mediaType !== "application/json") {
    return problem(415, "UNSUPPORTED_MEDIA_TYPE", "Send the sign-in as JSON.");
  }

  const text = await readCapped(request.clone().body, MAX_SIGN_IN_BYTES);
  if (text === null) return problem(413, "PAYLOAD_TOO_LARGE", "That sign-in is too large.");
  try {
    return { email: (JSON.parse(text) as { email?: unknown } | null)?.email };
  } catch {
    // better-auth refuses JSON that does not parse before it checks a password.
    return { email: undefined };
  }
}

/** A body as text, or null once it passes `limit` bytes. */
async function readCapped(
  body: ReadableStream<Uint8Array> | null,
  limit: number,
): Promise<string | null> {
  if (!body) return "";
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > limit) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(bytes);
}

let accountHmacKey: Promise<CryptoKey> | undefined;

/** The label the account key's HMAC key is derived from the site's secret under. */
const ACCOUNT_KEY_LABEL = "awbrn:auth-rate-limit:v1";

/**
 * The account an email names, as an HMAC of it under a key derived from the
 * site's secret, so the limiter is never handed an address or one it could
 * look up. better-auth signs cookies with HMAC under the secret itself, so the
 * secret is not used directly: a key here is never a signature it would take.
 *
 * better-auth accepts only an ASCII email and lowercases it before it looks
 * the account up, and this folds every spelling it would treat as one.
 */
async function accountKey(email: unknown): Promise<string | null> {
  // better-auth refuses a sign-in without a string email before it checks a
  // password, so one this cannot read guesses nothing.
  if (typeof email !== "string") return null;

  accountHmacKey ??= deriveAccountHmacKey();
  const normalized = email.trim().toLowerCase();
  const mac = await crypto.subtle.sign(
    "HMAC",
    await accountHmacKey,
    new TextEncoder().encode(normalized),
  );
  const hex = Array.from(new Uint8Array(mac), (byte) => byte.toString(16).padStart(2, "0"));
  return `account:${hex.join("")}`;
}

async function deriveAccountHmacKey(): Promise<CryptoKey> {
  const hmac = (raw: BufferSource) =>
    crypto.subtle.importKey("raw", raw, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const secret = await hmac(new TextEncoder().encode(env.AUTH_SECRET));
  const derived = await crypto.subtle.sign(
    "HMAC",
    secret,
    new TextEncoder().encode(ACCOUNT_KEY_LABEL),
  );
  return hmac(derived);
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

function problem(status: number, code: string, message: string): Response {
  return Response.json({ code, message }, { status });
}
