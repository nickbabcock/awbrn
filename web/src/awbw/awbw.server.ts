import { exports, waitUntil } from "cloudflare:workers";
import { parseAwbwGame, parseAwbwUsername } from "./parsers";
import { awbwMapDataSchema, type AwbwGameSnapshot, type AwbwMapData } from "./schemas";
import { AWBW_GATEWAY_BUSY_HEADER, AWBW_REQUESTER_HEADER } from "./awbw_gateway";
import { getRequestSession } from "#/auth/auth.server.ts";
import { rateLimitBindings, requestActorKey, requireRateLimit } from "#/rate_limit.ts";
import { UserFacingError } from "#/user_facing_error.ts";

const AWBW_FETCH_TIMEOUT_MS = 5000;
const AWBW_EDGE_TTL_SECONDS = 60 * 60 * 24 * 7;
const AWBW_SUCCESS_CACHE_CONTROL = `public, s-maxage=${AWBW_EDGE_TTL_SECONDS}, max-age=0, must-revalidate`;
const AWBW_NO_STORE_CACHE_CONTROL = "no-store";

/**
 * The types the proxy serves, whatever AWBW labels its answer with. The body
 * comes from AWBW and a map's name and author are written by its players, so
 * a label AWBW changed (an HTML error page, say) must not let a browser run
 * it as a page of this site.
 */
const AWBW_MAP_CONTENT_TYPE = "application/json";
const AWBW_SMALLMAP_CONTENT_TYPE = "image/png";
const AWBW_TEXT_CONTENT_TYPE = "text/plain; charset=utf-8";

/** The first bytes of every PNG file. */
const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

/**
 * Bumped when what may be cached changes, so entries kept under the old rules
 * are not served for the rest of their week.
 */
const AWBW_CACHE_VERSION = "v2";

export async function fetchAwbwUsernameResponse(
  request: Request,
  userId: number,
): Promise<Response> {
  return withCachedResponse(request, awbwCacheKey(request, `user/${userId}`), async () => {
    const requester = await requireAwbwRateLimit(request, "user");
    return fetchAwbwUsername(userId, requester);
  });
}

export async function fetchAwbwUsername(userId: number, requester: string): Promise<Response> {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => {
    controller.abort();
  }, AWBW_FETCH_TIMEOUT_MS);

  try {
    const response = await fetchThroughGateway("user", userId, requester, controller.signal);
    if (isGatewayBusy(response)) return createBusyResponse(response);
    if (!response.ok) {
      return Response.json(
        { userId, username: null },
        {
          headers: { "Cache-Control": AWBW_NO_STORE_CACHE_CONTROL },
          status: 502,
        },
      );
    }

    const html = await response.text();
    const username = parseAwbwUsername(html);

    return Response.json(
      { userId, username },
      {
        headers: {
          "Cache-Control":
            username !== null ? AWBW_SUCCESS_CACHE_CONTROL : AWBW_NO_STORE_CACHE_CONTROL,
        },
      },
    );
  } catch {
    return Response.json(
      { userId, username: null },
      {
        headers: { "Cache-Control": AWBW_NO_STORE_CACHE_CONTROL },
        status: 502,
      },
    );
  } finally {
    clearTimeout(timeoutId);
  }
}

/** What reading an AWBW game gives, or why it gives no game. */
export type AwbwGameResult =
  | { status: "found"; game: AwbwGameSnapshot }
  | { status: "notFound" | "rateLimited" | "unavailable" };

/**
 * The armies, map and turn of an AWBW game, read from its game page.
 *
 * A game changes on every turn, so nothing keeps the answer.
 */
export async function readAwbwGame(request: Request, gameId: number): Promise<AwbwGameResult> {
  let requester: string;
  try {
    requester = await requireAwbwRateLimit(request, "game");
  } catch (error) {
    if (error instanceof Response && error.status === 429) return { status: "rateLimited" };
    throw error;
  }
  const controller = new AbortController();
  const timeoutId = setTimeout(() => {
    controller.abort();
  }, AWBW_FETCH_TIMEOUT_MS);

  try {
    const response = await fetchThroughGateway("game", gameId, requester, controller.signal);
    // A full queue says try again in a moment, as a spent limit does.
    if (isGatewayBusy(response)) return { status: "rateLimited" };
    if (!response.ok) return { status: "unavailable" };

    const game = parseAwbwGame(await response.text(), gameId);
    if (game === null || game.armies.length === 0) return { status: "notFound" };
    return { status: "found", game };
  } catch {
    return { status: "unavailable" };
  } finally {
    clearTimeout(timeoutId);
  }
}

export async function fetchAwbwMapResponse(request: Request, mapId: number): Promise<Response> {
  return withCachedResponse(request, awbwCacheKey(request, `map/${mapId}.json`), async () => {
    const requester = await requireAwbwRateLimit(request, "map");
    return fetchAwbwMap(mapId, requester);
  });
}

export async function fetchAwbwSmallMapResponse(
  request: Request,
  mapId: number,
): Promise<Response> {
  return withCachedResponse(request, awbwCacheKey(request, `smallmap/${mapId}.png`), async () => {
    const requester = await requireAwbwRateLimit(request, "smallmap");
    return fetchAwbwSmallMap(mapId, requester);
  });
}

export async function fetchAwbwMap(mapId: number, requester: string): Promise<Response> {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => {
    controller.abort();
  }, AWBW_FETCH_TIMEOUT_MS);

  try {
    const response = await fetchThroughGateway("map", mapId, requester, controller.signal);
    if (isGatewayBusy(response)) return createBusyResponse(response);
    if (response.status === 404) {
      return createProxyResponse("Not Found", { status: 404, cacheable: false });
    }
    if (!response.ok) {
      return createProxyResponse("Bad Gateway", { status: 502, cacheable: false });
    }

    const body = await response.text();
    let payload: unknown;

    try {
      payload = JSON.parse(body);
    } catch {
      return createProxyResponse("Bad Gateway", { status: 502, cacheable: false });
    }

    return createProxyResponse(body, {
      status: response.status,
      cacheable: awbwMapDataSchema.safeParse(payload).success,
      contentType: AWBW_MAP_CONTENT_TYPE,
    });
  } catch {
    return createProxyResponse("Bad Gateway", { status: 502, cacheable: false });
  } finally {
    clearTimeout(timeoutId);
  }
}

export async function fetchAwbwSmallMap(mapId: number, requester: string): Promise<Response> {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => {
    controller.abort();
  }, AWBW_FETCH_TIMEOUT_MS);

  try {
    const response = await fetchThroughGateway("smallmap", mapId, requester, controller.signal);
    if (isGatewayBusy(response)) return createBusyResponse(response);
    if (response.status === 404) {
      return createProxyResponse("Not Found", { status: 404, cacheable: false });
    }
    if (!response.ok) {
      return createProxyResponse("Bad Gateway", { status: 502, cacheable: false });
    }

    const body = await response.arrayBuffer();
    if (!isPng(body)) {
      return createProxyResponse("Bad Gateway", { status: 502, cacheable: false });
    }

    return createProxyResponse(body, {
      cacheable: true,
      contentType: AWBW_SMALLMAP_CONTENT_TYPE,
      status: response.status,
    });
  } catch {
    return createProxyResponse("Bad Gateway", { status: 502, cacheable: false });
  } finally {
    clearTimeout(timeoutId);
  }
}

/** A map's data for the catalog, fetched on behalf of `requester`. */
export async function fetchAwbwMapData(mapId: number, requester: string): Promise<AwbwMapData> {
  const response = await fetchAwbwMap(mapId, requester);

  if (response.status === 404) {
    throw new UserFacingError("Map not found");
  }

  if (response.status === 503) {
    throw new UserFacingError("Too many AWBW requests; try again in a moment");
  }

  if (!response.ok) {
    throw new UserFacingError("Failed to fetch map");
  }

  const parsed = awbwMapDataSchema.safeParse(await response.json());

  if (!parsed.success) {
    throw new UserFacingError("Map payload was invalid");
  }

  return parsed.data;
}

type AwbwResourceKind = "map" | "smallmap" | "user" | "game";

async function fetchThroughGateway(
  kind: AwbwResourceKind,
  id: number,
  requester: string,
  signal: AbortSignal,
): Promise<Response> {
  const stub = exports.AwbwGatewayDurableObject.getByName("global");
  return stub.fetch(`https://awbw-gateway/${kind}/${id}`, {
    headers: { [AWBW_REQUESTER_HEADER]: requester },
    signal,
  });
}

/**
 * Who the gateway's queue shares itself out between: the network, cut wider
 * for IPv6 (/56) than the rate limit is. A household or small site is usually
 * handed a /56 or wider, so every /64 in it is one requester to the queue,
 * while the rate limit keeps the /64 to spare a carrier's neighboring
 * subscribers.
 */
export function awbwRequesterKey(request: Request): string {
  return requestActorKey(request, 56);
}

/**
 * Spend one of the requester's AWBW lookups, and name the requester for the
 * gateway's queue.
 *
 * The network a request comes from is always limited (an IPv6 client by its
 * /64). A signed-in player is also limited as themselves, so moving between
 * networks does not reset their count.
 */
async function requireAwbwRateLimit(request: Request, kind: AwbwResourceKind): Promise<string> {
  const limiter = rateLimitBindings().AWBW_ACTOR_RATE_LIMITER;
  await requireRateLimit(limiter, `${kind}:${requestActorKey(request)}`);

  const userId = await requestUserId(request);
  if (userId !== null) await requireRateLimit(limiter, `${kind}:user:${userId}`);
  return awbwRequesterKey(request);
}

async function requestUserId(request: Request): Promise<string | null> {
  try {
    return (await getRequestSession(request))?.user.id ?? null;
  } catch {
    return null;
  }
}

/**
 * The edge cache key of an AWBW resource.
 *
 * It is built from the resource and its id alone, so a query string or another
 * spelling of the same path is the same entry, not a miss that reaches AWBW.
 */
function awbwCacheKey(request: Request, resource: string): Request {
  return new Request(new URL(`/api/awbw/${AWBW_CACHE_VERSION}/${resource}`, request.url));
}

function isPng(body: ArrayBuffer): boolean {
  const bytes = new Uint8Array(body, 0, Math.min(body.byteLength, PNG_SIGNATURE.length));
  return (
    bytes.length === PNG_SIGNATURE.length && PNG_SIGNATURE.every((byte, i) => bytes[i] === byte)
  );
}

/**
 * The gateway's queue is full. AWBW's own errors, a 503 among them, stay a
 * 502: they say nothing about when to try again.
 */
function isGatewayBusy(response: Response): boolean {
  return response.status === 503 && response.headers.has(AWBW_GATEWAY_BUSY_HEADER);
}

/** Pass the gateway's "busy" on with when to try again, so a caller can wait and retry. */
function createBusyResponse(response: Response): Response {
  return createProxyResponse("Service Unavailable", {
    cacheable: false,
    headers: { "Retry-After": response.headers.get("Retry-After") ?? "1" },
    status: 503,
  });
}

interface ResponseOptions {
  cacheable: boolean;
  contentType?: string;
  headers?: Record<string, string>;
  status?: number;
}

/**
 * A proxied answer. Its headers are kept with it in the edge cache, so a
 * cached answer is served with them too.
 */
function createProxyResponse(
  body: string | ArrayBuffer,
  {
    cacheable,
    contentType = AWBW_TEXT_CONTENT_TYPE,
    headers: extra,
    status = 200,
  }: ResponseOptions,
): Response {
  const headers = new Headers({
    ...extra,
    "Cache-Control": cacheable ? AWBW_SUCCESS_CACHE_CONTROL : AWBW_NO_STORE_CACHE_CONTROL,
    "Content-Type": contentType,
    "X-Content-Type-Options": "nosniff",
  });

  return new Response(body, { headers, status });
}

async function matchCachedResponse(cacheKey: Request): Promise<Response | null> {
  const cache = getEdgeCache();
  if (!cache) {
    return null;
  }

  return (await cache.match(cacheKey)) ?? null;
}

async function withCachedResponse(
  request: Request,
  cacheKey: Request,
  produceResponse: () => Promise<Response>,
): Promise<Response> {
  const cachedResponse = await matchCachedResponse(cacheKey);
  if (cachedResponse) {
    console.log(`[awbw-cache] hit ${request.method} ${cacheKey.url}`);
    return cachedResponse;
  }

  console.log(`[awbw-cache] miss ${request.method} ${cacheKey.url}; fetching upstream`);
  return maybeCacheResponse(cacheKey, await produceResponse());
}

function maybeCacheResponse(cacheKey: Request, response: Response): Response {
  const cache = getEdgeCache();
  if (!cache || response.headers.get("Cache-Control") !== AWBW_SUCCESS_CACHE_CONTROL) {
    return response;
  }

  waitUntil(cache.put(cacheKey, response.clone()));
  return response;
}

function getEdgeCache(): Cache | null {
  return (globalThis.caches as (CacheStorage & { default?: Cache }) | undefined)?.default ?? null;
}
