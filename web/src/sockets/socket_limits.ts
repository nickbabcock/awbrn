/**
 * Limits on what a socket may send a durable object. The object answers one
 * message at a time, so a flood or a huge message holds up everybody else's.
 * A socket over a limit is closed, and its page reconnects after a backoff.
 */

/** The WebSocket protocol's own "message too big". */
export const SOCKET_MESSAGE_TOO_BIG = 1009;

export const SOCKET_TOO_MANY_MESSAGES = 4029;

export interface MessageRate {
  burst: number;
  perSecond: number;
}

/**
 * A budget of messages that fills at a steady rate, up to a ceiling. In memory
 * only: an object hibernates once its sockets have been quiet long enough for
 * the budget to have filled anyway.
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

  take(now: number): boolean {
    const elapsed = Math.max(0, now - this.at) / 1000;
    this.tokens = Math.min(this.rate.burst, this.tokens + elapsed * this.rate.perSecond);
    this.at = now;
    if (this.tokens < 1) return false;
    this.tokens -= 1;
    return true;
  }
}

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
 * A budget for each name, such as a user's id. Past `maxNames` they are all
 * dropped, so the map stays bounded at the cost of one more burst for each.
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

/** Never more than the message's size in bytes, and read without encoding it. */
function messageLength(message: string | ArrayBuffer): number {
  return typeof message === "string" ? message.length : message.byteLength;
}

/** Whether a host reads `message`, closing the socket if it is over a limit. */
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
 * A socket is let in on the session cookie alone, and a browser may send that
 * cookie with an upgrade another site's page starts. A page cannot forge its
 * Origin, so it has to be the one the upgrade was sent to or the auth URL's. A
 * dev server also takes any port of this machine.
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
