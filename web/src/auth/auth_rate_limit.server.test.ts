import { describe, expect, it } from "vitest";
import { Route } from "#/routes/api/auth/$.ts";
import { clientNetworkKey, limitAuthRequest } from "./auth_rate_limit.server.ts";

// The limiters are the real local ones from wrangler.jsonc, whose counts last
// for the whole file, so every test takes addresses and emails of its own.
let addressCount = 0;

function address(): string {
  addressCount += 1;
  return `198.18.${addressCount >> 8}.${addressCount & 255}`;
}

function email(): string {
  return `limit-${crypto.randomUUID()}@example.com`;
}

function authRequest(path: string, ip: string, body: unknown = {}): Request {
  return new Request(`http://localhost:5173/api/auth${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", "CF-Connecting-IP": ip },
    body: JSON.stringify(body),
  });
}

async function statuses(requests: Request[]): Promise<(number | null)[]> {
  const out: (number | null)[] = [];
  for (const request of requests) out.push((await limitAuthRequest(request))?.status ?? null);
  return out;
}

describe("limitAuthRequest", () => {
  it("refuses a network's eleventh sign-in in a minute, and says when to retry", async () => {
    const ip = address();
    const tries = Array.from({ length: 10 }, () =>
      authRequest("/sign-in/email", ip, { email: email(), password: "guess" }),
    );
    expect(await statuses(tries)).toEqual(Array(10).fill(null));

    const refused = await limitAuthRequest(
      authRequest("/sign-in/email", ip, { email: email(), password: "guess" }),
    );
    expect(refused?.status).toBe(429);
    expect(refused?.headers.get("Retry-After")).toBe("60");
    expect(await refused?.json()).toEqual({
      code: "TOO_MANY_REQUESTS",
      message: "Too many tries. Wait a minute and try again.",
    });
  });

  it("refuses a sixth guess at one account, from however many networks", async () => {
    const target = email();
    const tries = Array.from({ length: 5 }, () =>
      authRequest("/sign-in/email", address(), { email: target, password: "guess" }),
    );
    expect(await statuses(tries)).toEqual(Array(5).fill(null));

    // better-auth lowercases an email before it looks the account up, so a
    // different spelling is a guess at the same account.
    const respelled = authRequest("/sign-in/email", address(), {
      email: ` ${target.toUpperCase()} `,
      password: "guess",
    });
    expect((await limitAuthRequest(respelled))?.status).toBe(429);
  });

  it("spends none of an account's tries on a network already refused", async () => {
    const ip = address();
    const filler = Array.from({ length: 10 }, () =>
      authRequest("/sign-in/email", ip, { email: email(), password: "guess" }),
    );
    await statuses(filler);

    const target = email();
    const blocked = Array.from({ length: 5 }, () =>
      authRequest("/sign-in/email", ip, { email: target, password: "guess" }),
    );
    expect(await statuses(blocked)).toEqual(Array(5).fill(429));

    // The owner, from elsewhere, still has every try.
    const owner = Array.from({ length: 5 }, () =>
      authRequest("/sign-in/email", address(), { email: target, password: "right" }),
    );
    expect(await statuses(owner)).toEqual(Array(5).fill(null));
  });

  it("counts an IPv6 /64 as one network for sign-ups", async () => {
    const tries = [
      authRequest("/sign-up/email", "2001:db8:5:1::1", {}),
      authRequest("/sign-up/email", "2001:db8:5:1::2", {}),
      authRequest("/sign-up/email", "2001:0DB8:0005:0001:ffff:1:2:3", {}),
      authRequest("/sign-up/email", "2001:db8:5:1:aaaa::9", {}),
    ];
    expect(await statuses(tries)).toEqual([null, null, null, 429]);

    const neighbor = authRequest("/sign-up/email", "2001:db8:5:2::1", {});
    expect((await limitAuthRequest(neighbor))?.status ?? null).toBeNull();
  });

  it("shares one limit across the endpoints that check a password", async () => {
    const ip = address();
    const tries = [
      authRequest("/change-password", ip),
      authRequest("/verify-password", ip),
      authRequest("/change-password/", ip),
      authRequest("//Change-Password", ip),
      authRequest("/%63hange-password", ip),
      authRequest("/delete-user", ip),
    ];
    expect(await statuses(tries)).toEqual([null, null, null, null, null, 429]);
  });

  it("leaves reading the session, signing out and every GET alone", async () => {
    const ip = address();
    const requests = Array.from({ length: 20 }, (_, i) =>
      i % 2
        ? authRequest("/sign-out", ip)
        : new Request("http://localhost:5173/api/auth/sign-in/email", {
            headers: { "CF-Connecting-IP": ip },
          }),
    );
    expect(await statuses(requests)).toEqual(Array(20).fill(null));
  });

  it("guards the /api/auth route", async () => {
    const ip = address();
    const post = Route.options.server?.handlers as unknown as {
      POST: (input: { request: Request }) => Promise<Response>;
    };
    for (let i = 0; i < 3; i += 1) {
      await post.POST({ request: authRequest("/sign-up/email", ip, { email: email() }) });
    }
    const refused = await post.POST({
      request: authRequest("/sign-up/email", ip, { email: email() }),
    });
    expect(refused.status).toBe(429);
  });
});

describe("clientNetworkKey", () => {
  function key(headers: Record<string, string>): string {
    return clientNetworkKey(new Request("http://localhost/", { headers }));
  }

  it("takes the address Cloudflare saw, never one the client forwarded", () => {
    expect(key({ "CF-Connecting-IP": "203.0.113.9", "X-Forwarded-For": "198.51.100.1" })).toBe(
      "ip:203.0.113.9",
    );
    expect(key({ "X-Forwarded-For": "198.51.100.1" })).toBe("ip:unknown");
  });

  it("writes every spelling of an IPv6 /64 the same way", () => {
    const expected = "ip6:2001:db8:0:1::/64";
    expect(key({ "CF-Connecting-IP": "2001:db8:0:1::5" })).toBe(expected);
    expect(key({ "CF-Connecting-IP": "2001:0DB8:0000:0001:1:2:3:4" })).toBe(expected);
    expect(key({ "CF-Connecting-IP": "2001:db8::1:0:0:0:7" })).toBe(expected);
    expect(key({ "CF-Connecting-IP": "2001:db8:0:1::192.0.2.1" })).toBe(expected);
    expect(key({ "CF-Connecting-IP": "::1" })).toBe("ip6:0:0:0:0::/64");
  });

  it("reads an IPv4-mapped address as the IPv4 address", () => {
    expect(key({ "CF-Connecting-IP": "::ffff:203.0.113.9" })).toBe("ip:203.0.113.9");
  });
});
