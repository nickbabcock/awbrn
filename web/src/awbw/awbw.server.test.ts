import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { env, exports } from "cloudflare:workers";
import { makeSignature } from "better-auth/crypto";
import { AWBW_GATEWAY_BUSY_HEADER, AWBW_REQUESTER_HEADER } from "./awbw_gateway.ts";
import { getAuth } from "#/auth/auth.server.ts";
import { pageSafeError } from "#/server_error_middleware.ts";
import {
  fetchAwbwMapData,
  fetchAwbwMapResponse,
  fetchAwbwSmallMapResponse,
  fetchAwbwUsernameResponse,
  readAwbwGame,
} from "./awbw.server.ts";

const SUCCESS_CACHE_CONTROL = "public, s-maxage=604800, max-age=0, must-revalidate";
const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]);

/** The cache key URL of an AWBW resource on example.com. */
function keyOf(resource: string): string {
  return `https://example.com/api/awbw/v2/${resource}`;
}

/** The URL of the cache key a call put or matched. */
function cacheKeyUrl(mock: ReturnType<typeof vi.fn>, call = 0): string {
  return (mock.mock.calls[call]![0] as Request).url;
}

/** The Cookie header of a user who is signed in. */
async function signedInCookie(): Promise<{ userId: string; cookie: string }> {
  const auth = await getAuth().$context;
  const id = crypto.randomUUID();
  const user = await auth.internalAdapter.createUser(
    { email: `awbw-${id}@example.com`, name: `Awbw ${id.slice(0, 8)}` },
    { method: "test" },
  );
  const { token } = await auth.internalAdapter.createSession(user.id);
  const signed = `${token}.${await makeSignature(token, auth.secret)}`;
  return { userId: user.id, cookie: `${auth.authCookies.sessionToken.name}=${signed}` };
}

function createValidMapPayload() {
  return {
    Name: "Foreign Invasion",
    Author: "AzarelAlt",
    "Player Count": 5,
    "Published Date": "2024-07-31 15:29:14",
    "Size X": 27,
    "Size Y": 21,
    "Terrain Map": [
      [1, 2],
      [3, 4],
    ],
    "Predeployed Units": [],
  };
}

describe("awbw edge caching", () => {
  const fetchMock = vi.fn<typeof fetch>();
  const cacheMatchMock = vi.fn();
  const cachePutMock = vi.fn();

  beforeEach(() => {
    fetchMock.mockReset();
    cacheMatchMock.mockReset();
    cachePutMock.mockReset();

    cacheMatchMock.mockResolvedValue(null);
    cachePutMock.mockResolvedValue(undefined);

    // The gateway is replaced with the mock, because a response made here
    // cannot be read in the durable object that the real gateway runs in.
    vi.spyOn(exports.AwbwGatewayDurableObject, "getByName").mockReturnValue({
      fetch: fetchMock,
    } as unknown as ReturnType<typeof exports.AwbwGatewayDurableObject.getByName>);
    vi.stubGlobal("caches", {
      default: {
        match: cacheMatchMock,
        put: cachePutMock,
      },
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("returns cached username responses without hitting AWBW", async () => {
    cacheMatchMock.mockResolvedValue(
      Response.json(
        { userId: 7, username: "Andy" },
        { headers: { "Cache-Control": SUCCESS_CACHE_CONTROL } },
      ),
    );

    const response = await fetchAwbwUsernameResponse(
      new Request("https://example.com/api/awbw/user/7"),
      7,
    );

    expect(fetchMock).not.toHaveBeenCalled();
    expect(cachePutMock).not.toHaveBeenCalled();
    expect(await response.json()).toEqual({ userId: 7, username: "Andy" });
  });

  it("caches successful username lookups for one week", async () => {
    fetchMock.mockResolvedValue(
      new Response("<div>Username: <i>Andy &amp; Max</i></div>", {
        headers: { "Content-Type": "text/html; charset=UTF-8" },
      }),
    );

    const response = await fetchAwbwUsernameResponse(
      new Request("https://example.com/api/awbw/user/7"),
      7,
    );

    expect(fetchMock).toHaveBeenCalledOnce();
    expect(response.headers.get("Cache-Control")).toBe(SUCCESS_CACHE_CONTROL);
    expect(await response.json()).toEqual({ userId: 7, username: "Andy & Max" });
    expect(cachePutMock).toHaveBeenCalledOnce();
    expect(cacheKeyUrl(cachePutMock)).toBe(keyOf("user/7"));
  });

  it("does not cache username parse failures", async () => {
    fetchMock.mockResolvedValue(new Response("<div>No username here</div>"));

    const response = await fetchAwbwUsernameResponse(
      new Request("https://example.com/api/awbw/user/7"),
      7,
    );

    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(await response.json()).toEqual({ userId: 7, username: null });
    expect(cachePutMock).not.toHaveBeenCalled();
  });

  it("returns cached map responses without hitting AWBW", async () => {
    const payload = createValidMapPayload();
    cacheMatchMock.mockResolvedValue(
      new Response(JSON.stringify(payload), {
        headers: {
          "Cache-Control": SUCCESS_CACHE_CONTROL,
          "Content-Type": "application/json",
        },
      }),
    );

    const response = await fetchAwbwMapResponse(
      new Request("https://example.com/api/awbw/map/162795.json"),
      162795,
    );

    expect(fetchMock).not.toHaveBeenCalled();
    expect(cachePutMock).not.toHaveBeenCalled();
    expect(await response.json()).toEqual(payload);
  });

  it("caches valid map payloads for one week", async () => {
    const payload = createValidMapPayload();
    fetchMock.mockResolvedValue(
      new Response(JSON.stringify(payload), {
        headers: { "Content-Type": "application/json" },
      }),
    );

    const request = new Request("https://example.com/api/awbw/map/162795.json");
    const response = await fetchAwbwMapResponse(request, 162795);

    expect(fetchMock).toHaveBeenCalledOnce();
    expect(response.headers.get("Cache-Control")).toBe(SUCCESS_CACHE_CONTROL);
    expect(response.headers.get("Content-Type")).toBe("application/json");
    expect(response.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(await response.json()).toEqual(payload);
    expect(cachePutMock).toHaveBeenCalledOnce();
    expect(cacheKeyUrl(cachePutMock)).toBe(keyOf("map/162795.json"));
  });

  it("does not cache AWBW map error payloads", async () => {
    fetchMock.mockResolvedValue(
      new Response(JSON.stringify({ err: true, message: "No map matches given ID" }), {
        headers: { "Content-Type": "application/json" },
      }),
    );

    const response = await fetchAwbwMapResponse(
      new Request("https://example.com/api/awbw/map/999999999.json"),
      999999999,
    );

    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(await response.json()).toEqual({ err: true, message: "No map matches given ID" });
    expect(cachePutMock).not.toHaveBeenCalled();
  });

  it("does not cache upstream failures", async () => {
    fetchMock.mockResolvedValue(new Response("boom", { status: 503 }));

    const response = await fetchAwbwMapResponse(
      new Request("https://example.com/api/awbw/map/162795.json"),
      162795,
    );

    expect(response.status).toBe(502);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(cachePutMock).not.toHaveBeenCalled();
  });

  it("caches small map thumbnails for one week", async () => {
    const imageBytes = PNG_BYTES;
    fetchMock.mockResolvedValue(
      new Response(imageBytes, {
        headers: { "Content-Type": "image/png" },
      }),
    );

    const request = new Request("https://example.com/api/awbw/smallmap/136204.png");
    const response = await fetchAwbwSmallMapResponse(request, 136204);

    expect(fetchMock).toHaveBeenCalledOnce();
    expect(response.headers.get("Cache-Control")).toBe(SUCCESS_CACHE_CONTROL);
    expect(response.headers.get("Content-Type")).toBe("image/png");
    expect(response.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(imageBytes);
    expect(cachePutMock).toHaveBeenCalledOnce();
    expect(cacheKeyUrl(cachePutMock)).toBe(keyOf("smallmap/136204.png"));
  });

  it("refuses a small map answer that is not a PNG and does not cache it", async () => {
    fetchMock.mockResolvedValue(
      new Response("<html><script>alert(1)</script></html>", {
        headers: { "Content-Type": "image/png" },
      }),
    );

    const response = await fetchAwbwSmallMapResponse(
      new Request("https://example.com/api/awbw/smallmap/136204.png"),
      136204,
    );

    expect(response.status).toBe(502);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(response.headers.get("Content-Type")).toBe("text/plain; charset=utf-8");
    expect(cachePutMock).not.toHaveBeenCalled();
  });

  it("serves and caches a small map as a PNG whatever type AWBW labels it with", async () => {
    fetchMock.mockResolvedValue(
      new Response(PNG_BYTES, { headers: { "Content-Type": "text/html" } }),
    );

    const response = await fetchAwbwSmallMapResponse(
      new Request("https://example.com/api/awbw/smallmap/136204.png"),
      136204,
    );

    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toBe("image/png");
    expect(response.headers.get("Cache-Control")).toBe(SUCCESS_CACHE_CONTROL);
    expect(cachePutMock).toHaveBeenCalledOnce();
  });

  it("serves and caches a map as JSON whatever type AWBW labels it with", async () => {
    const payload = createValidMapPayload();
    payload.Name = "<img src=x onerror=alert(1)>";
    fetchMock.mockResolvedValue(
      new Response(JSON.stringify(payload), {
        headers: { "Content-Type": "text/html; charset=UTF-8" },
      }),
    );

    const response = await fetchAwbwMapResponse(
      new Request("https://example.com/api/awbw/map/162795.json"),
      162795,
    );

    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toBe("application/json");
    expect(response.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(response.headers.get("Cache-Control")).toBe(SUCCESS_CACHE_CONTROL);
    expect(await response.json()).toEqual(payload);
    expect(cachePutMock).toHaveBeenCalledOnce();
  });

  it("refuses a map answer that is not JSON and does not cache it", async () => {
    fetchMock.mockResolvedValue(
      new Response("<html><body>Maintenance</body></html>", {
        headers: { "Content-Type": "text/html; charset=UTF-8" },
      }),
    );

    const response = await fetchAwbwMapResponse(
      new Request("https://example.com/api/awbw/map/162795.json"),
      162795,
    );

    expect(response.status).toBe(502);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(response.headers.get("Content-Type")).toBe("text/plain; charset=utf-8");
    expect(response.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(await response.text()).toBe("Bad Gateway");
    expect(cachePutMock).not.toHaveBeenCalled();
  });

  it("caches a map served as JSON with a charset", async () => {
    fetchMock.mockResolvedValue(
      new Response(JSON.stringify(createValidMapPayload()), {
        headers: { "Content-Type": "application/json; charset=utf-8" },
      }),
    );

    const response = await fetchAwbwMapResponse(
      new Request("https://example.com/api/awbw/map/162795.json"),
      162795,
    );

    expect(response.headers.get("Cache-Control")).toBe(SUCCESS_CACHE_CONTROL);
    expect(response.headers.get("Content-Type")).toBe("application/json");
    expect(cachePutMock).toHaveBeenCalledOnce();
  });

  it("keys the cache on the id alone, so a query string cannot reach AWBW", async () => {
    const payload = createValidMapPayload();
    cacheMatchMock.mockImplementation(async (key: Request) =>
      key.url === keyOf("map/162795.json")
        ? Response.json(payload, { headers: { "Cache-Control": SUCCESS_CACHE_CONTROL } })
        : undefined,
    );

    for (const url of [
      "https://example.com/api/awbw/map/162795.json?bust=1",
      "https://example.com/api/awbw/map/162795?bust=2",
      "https://example.com/api/awbw/map/0162795.JSON",
    ]) {
      const response = await fetchAwbwMapResponse(new Request(url), 162795);
      expect(await response.json()).toEqual(payload);
    }

    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("stores a miss under the key without the query string", async () => {
    fetchMock.mockResolvedValue(
      new Response(PNG_BYTES, { headers: { "Content-Type": "image/png" } }),
    );

    await fetchAwbwSmallMapResponse(
      new Request("https://example.com/api/awbw/smallmap/136204?v=1", {
        headers: { Cookie: "a=b" },
      }),
      136204,
    );
    await fetchAwbwUsernameResponse(new Request("https://example.com/api/awbw/user/7?v=1"), 7);

    expect(cacheKeyUrl(cacheMatchMock, 0)).toBe(keyOf("smallmap/136204.png"));
    expect(cacheKeyUrl(cachePutMock, 0)).toBe(keyOf("smallmap/136204.png"));
    expect((cachePutMock.mock.calls[0]![0] as Request).headers.get("Cookie")).toBeNull();
    expect(cacheKeyUrl(cacheMatchMock, 1)).toBe(keyOf("user/7"));
  });

  it("passes the gateway's busy on with when to retry", async () => {
    fetchMock.mockImplementation(
      async () =>
        new Response("AWBW gateway is busy", {
          status: 503,
          headers: { [AWBW_GATEWAY_BUSY_HEADER]: "1", "Retry-After": "2" },
        }),
    );

    const map = await fetchAwbwMapResponse(
      new Request("https://example.com/api/awbw/map/162795.json"),
      162795,
    );
    const smallMap = await fetchAwbwSmallMapResponse(
      new Request("https://example.com/api/awbw/smallmap/136204.png"),
      136204,
    );
    const user = await fetchAwbwUsernameResponse(
      new Request("https://example.com/api/awbw/user/7"),
      7,
    );
    const game = await readAwbwGame(new Request("https://example.com/planner"), 99);

    for (const response of [map, smallMap, user]) {
      expect(response.status).toBe(503);
      expect(response.headers.get("Cache-Control")).toBe("no-store");
      expect(response.headers.get("Retry-After")).toBe("2");
    }
    expect(game).toEqual({ status: "rateLimited" });
    expect(cachePutMock).not.toHaveBeenCalled();
  });

  it("tells a map import that AWBW is busy, past the server's error filter", async () => {
    fetchMock.mockResolvedValue(
      new Response("AWBW gateway is busy", {
        status: 503,
        headers: { [AWBW_GATEWAY_BUSY_HEADER]: "1", "Retry-After": "2" },
      }),
    );

    const refusal = await fetchAwbwMapData(162795, "ip:192.0.2.1").catch((error: unknown) => error);
    const shown = pageSafeError(
      refusal,
      new Request("https://example.com/maps"),
      "importAwbwMapFn",
    );

    expect((shown as Error).message).toBe("Too many AWBW requests; try again in a moment");
  });

  it("does not cache missing small map thumbnails", async () => {
    fetchMock.mockResolvedValue(new Response(null, { status: 404 }));

    const response = await fetchAwbwSmallMapResponse(
      new Request("https://example.com/api/awbw/smallmap/999999.png"),
      999999,
    );

    expect(response.status).toBe(404);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(cachePutMock).not.toHaveBeenCalled();
  });

  it("still works when Cache API is unavailable", async () => {
    vi.stubGlobal("caches", undefined);
    fetchMock.mockResolvedValue(new Response("<div>Username: <i>Andy</i></div>"));

    const response = await fetchAwbwUsernameResponse(
      new Request("https://example.com/api/awbw/user/7"),
      7,
    );

    expect(await response.json()).toEqual({ userId: 7, username: "Andy" });
    expect(response.headers.get("Cache-Control")).toBe(SUCCESS_CACHE_CONTROL);
    expect(cachePutMock).not.toHaveBeenCalled();
  });

  it("reads a game page through the gateway and never caches it", async () => {
    const playersInfo = {
      "7": {
        players_id: 7,
        users_username: "Rachel player",
        players_team: "B",
        players_order: 1,
        players_eliminated: "N",
        players_co_id: 28,
        players_co_power: 90000,
        players_co_power_on: "N",
        co_max_power: 270000,
        co_max_spower: 540000,
        players_co_max_power: 270000,
        players_co_max_spower: 540000,
        players_funds: "?",
        countries_code: "bm",
      },
    };
    fetchMock.mockResolvedValue(
      new Response(
        `<script>let playersInfo = ${JSON.stringify(playersInfo)};\nlet currentTurn = 7;</script>` +
          `<a href="prevmaps.php?maps_id=12">Map</a>`,
      ),
    );

    const result = await readAwbwGame(new Request("https://example.com/planner"), 99);

    expect(fetchMock.mock.calls[0]![0]).toBe("https://awbw-gateway/game/99");
    if (result.status !== "found") throw new Error(`expected a game, got ${result.status}`);
    expect(result.game.mapId).toBe(12);
    expect(result.game.activePlayerId).toBe(7);
    expect(cachePutMock).not.toHaveBeenCalled();
  });

  it("finds no game on a page without a game", async () => {
    fetchMock.mockResolvedValue(new Response("<html>No game</html>"));

    const result = await readAwbwGame(new Request("https://example.com/planner"), 99);

    expect(result).toEqual({ status: "notFound" });
  });

  it("reports a rate-limited requester without asking AWBW", async () => {
    vi.spyOn(env.AWBW_ACTOR_RATE_LIMITER, "limit").mockResolvedValue({ success: false });

    const result = await readAwbwGame(new Request("https://example.com/planner"), 99);

    expect(result).toEqual({ status: "rateLimited" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("reports AWBW as unavailable when the gateway fails", async () => {
    fetchMock.mockResolvedValue(new Response("Bad Gateway", { status: 502 }));

    const result = await readAwbwGame(new Request("https://example.com/planner"), 99);

    expect(result).toEqual({ status: "unavailable" });
  });
});

describe("awbw rate limit keys", () => {
  const fetchMock = vi.fn<typeof fetch>();

  beforeEach(() => {
    fetchMock.mockReset();
    fetchMock.mockResolvedValue(new Response("<html>No game</html>"));
    vi.spyOn(exports.AwbwGatewayDurableObject, "getByName").mockReturnValue({
      fetch: fetchMock,
    } as unknown as ReturnType<typeof exports.AwbwGatewayDurableObject.getByName>);
    vi.stubGlobal("caches", undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  function from(address: string, cookie?: string): Request {
    const headers = new Headers({ "CF-Connecting-IP": address });
    if (cookie) headers.set("Cookie", cookie);
    return new Request("https://example.com/planner", { headers });
  }

  it("counts every address of an IPv6 /64 as one requester", async () => {
    const limit = vi.spyOn(env.AWBW_ACTOR_RATE_LIMITER, "limit");

    await readAwbwGame(from("2001:db8:1:2::1"), 99);
    await readAwbwGame(from("2001:0db8:0001:0002:dead:beef:0:7"), 99);
    await readAwbwGame(from("2001:db8:1:3::1"), 99);

    expect(limit.mock.calls.map(([options]) => options.key)).toEqual([
      "game:ip6:2001:db8:1:2::/64",
      "game:ip6:2001:db8:1:2::/64",
      "game:ip6:2001:db8:1:3::/64",
    ]);
  });

  it("names the requester to the gateway by its /56", async () => {
    await readAwbwGame(from("2001:db8:1:2::1"), 99);
    await readAwbwGame(from("203.0.113.9"), 99);

    const requesters = fetchMock.mock.calls.map(([, init]) =>
      new Headers(init?.headers).get(AWBW_REQUESTER_HEADER),
    );
    // The queue shares itself out by the /56, wider than the limit's /64.
    expect(requesters).toEqual(["ip6:2001:db8:1:0::/56", "ip:203.0.113.9"]);
  });

  it("also limits a signed-in player as themselves", async () => {
    const { userId, cookie } = await signedInCookie();
    const limit = vi.spyOn(env.AWBW_ACTOR_RATE_LIMITER, "limit");

    await readAwbwGame(from("203.0.113.9", cookie), 99);

    expect(limit.mock.calls.map(([options]) => options.key)).toEqual([
      "game:ip:203.0.113.9",
      `game:user:${userId}`,
    ]);
  });

  it("refuses a signed-in player over their own limit on a fresh network", async () => {
    const { userId, cookie } = await signedInCookie();
    vi.spyOn(env.AWBW_ACTOR_RATE_LIMITER, "limit").mockImplementation(async ({ key }) => ({
      success: key !== `game:user:${userId}`,
    }));

    const result = await readAwbwGame(from("198.51.100.4", cookie), 99);

    expect(result).toEqual({ status: "rateLimited" });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
