/**
 * What a socket to one of the site's durable objects may cost it.
 *
 * A durable object answers one message at a time, so a socket that sends
 * faster than it is answered, or sends one message large enough to take a
 * while to read, holds up everybody else's. Each of these is checked before a
 * message is read, and a socket over its limit is closed with a code that
 * says which limit it reached. The page reconnects after any of them, after
 * its usual backoff, and the worker limits how often it may.
 */

/**
 * The close code of a socket that sent one message larger than its host
 * reads: the protocol's own "message too big".
 */
export const SOCKET_MESSAGE_TOO_BIG = 1009;

/** The close code of a socket that sent messages faster than its budget lets it. */
export const SOCKET_TOO_MANY_MESSAGES = 4029;

/** How many messages a budget holds at most, and how fast it fills again. */
export interface MessageRate {
  /** The most messages sent at once that are let through. */
  burst: number;
  /** The messages a second that are let through for as long as they come. */
  perSecond: number;
}

/**
 * A budget of messages that fills at a steady rate, up to a ceiling.
 *
 * It is kept in memory. A durable object that hibernates drops it, and the
 * object only hibernates once its sockets have been quiet for a while, by
 * which time the budget would have filled again anyway.
 */
export class TokenBucket {
  private tokens: number;
  private at: number;

  constructor(
    private readonly rate: MessageRate,
    now: number,
  ) {
    this.tokens = rate.burst;
    this.at = now;
  }

  /** Spend one message, or say there is none left to spend. */
  take(now: number): boolean {
    const elapsed = Math.max(0, now - this.at) / 1000;
    this.tokens = Math.min(this.rate.burst, this.tokens + elapsed * this.rate.perSecond);
    this.at = now;
    if (this.tokens < 1) return false;
    this.tokens -= 1;
    return true;
  }
}

/** One {@link TokenBucket} for each socket, made the first time it sends. */
export class SocketBudgets {
  private readonly buckets = new WeakMap<WebSocket, TokenBucket>();

  constructor(private readonly rate: MessageRate) {}

  take(ws: WebSocket, now: number): boolean {
    let bucket = this.buckets.get(ws);
    if (bucket === undefined) {
      bucket = new TokenBucket(this.rate, now);
      this.buckets.set(ws, bucket);
    }
    return bucket.take(now);
  }
}

/**
 * One {@link TokenBucket} for each name, such as a user's id, made the first
 * time it is spent from.
 *
 * Names are not let go of as sockets are, so past `maxNames` the budgets are
 * all dropped and start again full: what that hands back to anybody is one
 * burst, and the names cannot grow without end in the meantime.
 */
export class NamedBudgets {
  private readonly buckets = new Map<string, TokenBucket>();

  constructor(
    private readonly rate: MessageRate,
    private readonly maxNames = 1_000,
  ) {}

  take(name: string, now: number): boolean {
    let bucket = this.buckets.get(name);
    if (bucket === undefined) {
      if (this.buckets.size >= this.maxNames) this.buckets.clear();
      bucket = new TokenBucket(this.rate, now);
      this.buckets.set(name, bucket);
    }
    return bucket.take(now);
  }
}

/**
 * An upper bound on a message's size in bytes, read without decoding it: a
 * string's length in UTF-16 units is never more than its UTF-8 bytes, so a
 * string over the limit by length is over it by bytes too.
 */
export function messageLength(message: string | ArrayBuffer): number {
  return typeof message === "string" ? message.length : message.byteLength;
}

/**
 * Whether a host reads `message` from `ws`, closing the socket if not: one
 * longer than `maxLength`, or one past the socket's budget, closes it with a
 * code that says which.
 */
export function admitSocketMessage(
  ws: WebSocket,
  message: string | ArrayBuffer,
  limits: { maxLength: number; budgets: SocketBudgets; now: number },
): boolean {
  if (messageLength(message) > limits.maxLength) {
    closeSocket(ws, SOCKET_MESSAGE_TOO_BIG, "message too big");
    return false;
  }
  if (!limits.budgets.take(ws, limits.now)) {
    closeSocket(ws, SOCKET_TOO_MANY_MESSAGES, "too many messages");
    return false;
  }
  return true;
}

/** Close `ws`, if it is still open to be closed. */
export function closeSocket(ws: WebSocket, code: number, reason: string): void {
  try {
    ws.close(code, reason);
  } catch {
    // Already closed.
  }
}

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

/**
 * Whether a socket upgrade comes from one of the site's own pages.
 *
 * A socket is let in on the session cookie alone. Whether a browser sends
 * that cookie with an upgrade a page of another site starts is up to the
 * cookie's SameSite and to the browser, and a page on a sibling subdomain is
 * the same site to the cookie. What no page can do is name another origin
 * than its own, so the upgrade has to name the site's: the origin it was
 * sent to, or the one the site's auth is served from. An upgrade that names
 * none is not from a page, and is refused too. A dev server also takes a page
 * served from this machine on any port.
 */
export function isSiteOrigin(
  request: Request,
  siteUrl: string | undefined,
  isDev: boolean,
): boolean {
  const origin = request.headers.get("Origin");
  if (origin === null || origin === "null") return false;
  if (origin === new URL(request.url).origin) return true;
  if (siteUrl !== undefined && URL.canParse(siteUrl) && origin === new URL(siteUrl).origin) {
    return true;
  }
  if (!isDev || !URL.canParse(origin)) return false;
  const page = new URL(origin);
  return (
    (page.protocol === "http:" || page.protocol === "https:") && LOOPBACK_HOSTS.has(page.hostname)
  );
}

/** The answer to an upgrade from a page that is not the site's, or `null` to go on with it. */
export function crossSiteUpgrade(
  request: Request,
  siteUrl: string | undefined,
  isDev: boolean,
): Response | null {
  return isSiteOrigin(request, siteUrl, isDev) ? null : new Response("Forbidden", { status: 403 });
}
