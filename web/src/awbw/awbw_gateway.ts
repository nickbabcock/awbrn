import { DurableObject } from "cloudflare:workers";

const AWBW_BASE_URL = "https://awbw.amarriner.com";
const FETCH_TIMEOUT_MS = 5_000;
const MAX_CONCURRENT_REQUESTS = 2;
const MINIMUM_START_INTERVAL_MS = 300;

/**
 * How many fetches may wait to start.
 *
 * Starts are spaced 300 ms apart, so a fetch further back than this would not
 * start before the worker's 5 s timeout gave up on it. Saying "busy" at once
 * is kinder than a wait that ends the same way.
 */
export const MAX_QUEUED_REQUESTS = 16;

/**
 * How long a queued fetch is kept for the requests waiting on it.
 *
 * The worker gives up after 5 s. Its giving up does not reach this object
 * (a request's signal does not fire here), so a queued fetch is given the same
 * deadline instead, and one past it is dropped rather than fetched for nobody.
 */
export const QUEUE_DEADLINE_MS = 5_000;

/** The header the worker names the requester in, so the queue can share itself out. */
export const AWBW_REQUESTER_HEADER = "X-Awbw-Requester";

/** The header that marks a 503 as the gateway's own "busy", not AWBW's. */
export const AWBW_GATEWAY_BUSY_HEADER = "X-Awbw-Gateway-Busy";

/** Who is asking AWBW, so its operators can tell this site's traffic apart and find us. */
export const AWBW_USER_AGENT = "awbrn (+https://github.com/nickbabcock/awbrn)";

interface BufferedResponse {
  body: ArrayBuffer;
  headers: [string, string][];
  status: number;
}

/**
 * One fetch of one AWBW page, shared by every request for that page that
 * arrives while it is queued or running.
 */
interface Upstream {
  /** When the last request waiting on it gives up, if it has not started by then. */
  deadline: number;
  key: string;
  reject: (error: unknown) => void;
  /** The requester whose request queued it, who it counts against. */
  requester: string;
  /** Every requester waiting on it, the one who queued it among them. */
  requesters: Set<string>;
  resolve: (response: BufferedResponse) => void;
  result: Promise<BufferedResponse>;
  target: URL;
}

/** A queued fetch that was dropped to make room, or because everyone waiting on it gave up. */
class GatewayBusy extends Error {}

/**
 * The one queue between this site and AWBW.
 *
 * At most two fetches run at once, 300 ms apart. The queue is shared by
 * requesters (a network, named by the worker) rather than first come, first
 * served: the next fetch to start is one from the requester served longest
 * ago, and a requester arriving at a full queue takes the place of the newest
 * fetch of whoever holds the most. So one requester's backlog is served
 * between everyone else's, never ahead of it.
 */
export class AwbwGatewayDurableObject extends DurableObject<CloudflareBindings> {
  private activeRequests = 0;
  /** The start count at which each requester with a fetch queued or running was last served. */
  private readonly lastServed = new Map<string, number>();
  private nextStartAt = 0;
  private readonly pending: Upstream[] = [];
  private pumpTimer: ReturnType<typeof setTimeout> | null = null;
  private starts = 0;
  private readonly upstreams = new Map<string, Upstream>();

  async fetch(request: Request): Promise<Response> {
    const target = resolveAwbwTarget(new URL(request.url));
    if (!target) return new Response("Not Found", { status: 404 });

    const now = Date.now();
    this.shedExpired(now);

    const key = target.toString();
    const deadline = now + QUEUE_DEADLINE_MS;
    const requester = request.headers.get(AWBW_REQUESTER_HEADER) ?? "unknown";
    let upstream = this.upstreams.get(key);
    if (upstream) {
      // Asking for a page already on its way costs AWBW nothing.
      upstream.deadline = Math.max(upstream.deadline, deadline);
      upstream.requesters.add(requester);
    } else {
      if (this.pending.length >= MAX_QUEUED_REQUESTS && !this.makeRoomFor(requester)) {
        return busyResponse();
      }
      upstream = this.enqueue(key, target, requester, deadline);
    }

    this.pump();
    try {
      return createResponse(await upstream.result);
    } catch (error) {
      if (error instanceof GatewayBusy) return busyResponse();
      throw error;
    }
  }

  private enqueue(key: string, target: URL, requester: string, deadline: number): Upstream {
    let reject!: (error: unknown) => void;
    let resolve!: (response: BufferedResponse) => void;
    const result = new Promise<BufferedResponse>((resolveResult, rejectResult) => {
      reject = rejectResult;
      resolve = resolveResult;
    });

    const upstream: Upstream = {
      deadline,
      key,
      reject,
      requester,
      requesters: new Set([requester]),
      resolve,
      result,
      target,
    };
    const forget = () => {
      if (this.upstreams.get(key) === upstream) this.upstreams.delete(key);
    };
    void result.then(forget, forget);

    this.upstreams.set(key, upstream);
    this.pending.push(upstream);
    return upstream;
  }

  /**
   * Free a place in a full queue for a requester by dropping the newest fetch
   * of whoever holds the most, when they hold at least two more than the
   * requester. Shares even out rather than trade places. A page someone else
   * is also waiting on is never the one dropped: they would lose it for
   * holding less. So the holder chosen is the largest with a page of its own.
   */
  private makeRoomFor(requester: string): boolean {
    const held = new Map<string, number>();
    for (const upstream of this.pending) {
      held.set(upstream.requester, (held.get(upstream.requester) ?? 0) + 1);
    }
    const mine = held.get(requester) ?? 0;

    // The largest holder with a page of its own to give up.
    let victim: Upstream | undefined;
    let most = mine + 1;
    for (const [holder, count] of held) {
      if (count <= most) continue;
      const unshared = this.pending.findLast(
        (upstream) => upstream.requester === holder && upstream.requesters.size === 1,
      );
      if (unshared) {
        victim = unshared;
        most = count;
      }
    }
    if (!victim) return false;

    this.shed(victim);
    return true;
  }

  /** Drop the queued fetches whose every request has given up. */
  private shedExpired(now: number): void {
    for (const upstream of this.pending.filter((queued) => queued.deadline <= now)) {
      this.shed(upstream);
    }
  }

  private shed(upstream: Upstream): void {
    const index = this.pending.indexOf(upstream);
    if (index >= 0) this.pending.splice(index, 1);
    if (this.upstreams.get(upstream.key) === upstream) this.upstreams.delete(upstream.key);
    upstream.reject(new GatewayBusy());
  }

  /** The queued fetch of the requester served longest ago; the oldest of theirs. */
  private nextFair(): Upstream | undefined {
    let next: Upstream | undefined;
    let nextServed = Infinity;
    for (const upstream of this.pending) {
      const served = this.lastServed.get(upstream.requester) ?? 0;
      if (served < nextServed) {
        next = upstream;
        nextServed = served;
      }
    }
    return next;
  }

  private pump(): void {
    if (this.pumpTimer !== null || this.activeRequests >= MAX_CONCURRENT_REQUESTS) return;

    this.shedExpired(Date.now());
    if (this.pending.length === 0) return;

    const delay = Math.max(0, this.nextStartAt - Date.now());
    if (delay > 0) {
      this.pumpTimer = setTimeout(() => {
        this.pumpTimer = null;
        this.pump();
      }, delay);
      return;
    }

    const next = this.nextFair()!;
    this.pending.splice(this.pending.indexOf(next), 1);
    this.starts += 1;
    this.lastServed.set(next.requester, this.starts);
    this.forgetIdleRequesters();
    this.activeRequests += 1;
    this.nextStartAt = Date.now() + MINIMUM_START_INTERVAL_MS;
    void this.run(next);
    this.pump();
  }

  /** Keep the service record of requesters with a fetch queued or running only. */
  private forgetIdleRequesters(): void {
    const present = new Set([...this.upstreams.values()].map(({ requester }) => requester));
    for (const requester of this.lastServed.keys()) {
      if (!present.has(requester)) this.lastServed.delete(requester);
    }
  }

  private async run(upstream: Upstream): Promise<void> {
    try {
      upstream.resolve(await fetchBuffered(upstream.target));
    } catch (error) {
      upstream.reject(error);
    } finally {
      this.activeRequests -= 1;
      this.pump();
    }
  }
}

function busyResponse(): Response {
  return new Response("AWBW gateway is busy", {
    status: 503,
    headers: { [AWBW_GATEWAY_BUSY_HEADER]: "1", "Retry-After": "1" },
  });
}

function resolveAwbwTarget(requestUrl: URL): URL | null {
  const match = /^\/(map|smallmap|user|game)\/(\d+)$/.exec(requestUrl.pathname);
  if (!match) return null;

  const [, kind, id] = match;
  switch (kind) {
    case "map":
      return new URL(`/api/map/map_info.php?maps_id=${id}`, AWBW_BASE_URL);
    case "smallmap":
      return new URL(`/smallmaps/${id}.png`, AWBW_BASE_URL);
    case "user":
      return new URL(`/profile.php?users_id=${id}`, AWBW_BASE_URL);
    case "game":
      return new URL(`/game.php?games_id=${id}`, AWBW_BASE_URL);
    default:
      return null;
  }
}

async function fetchBuffered(target: URL): Promise<BufferedResponse> {
  const response = await fetch(target, {
    headers: { "User-Agent": AWBW_USER_AGENT },
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  return {
    body: await response.arrayBuffer(),
    // Only the gateway says it is busy; the same header from AWBW means nothing.
    headers: [...response.headers.entries()].filter(
      ([name]) => name.toLowerCase() !== AWBW_GATEWAY_BUSY_HEADER.toLowerCase(),
    ),
    status: response.status,
  };
}

function createResponse(response: BufferedResponse): Response {
  return new Response(response.body.slice(0), {
    headers: response.headers,
    status: response.status,
  });
}
