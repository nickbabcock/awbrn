import { env } from "cloudflare:workers";
import { describe, expect, it, vi } from "vitest";
import { Route } from "#/routes/api/auth/$.ts";
import { clientNetworkKey, limitAuthRequest, widen } from "./auth_rate_limit.server.ts";

// The limiters are the real local ones from wrangler.jsonc, whose counts last
// for the whole file, so every test takes addresses and emails of its own.
let addressCount = 0;

function address(): string {
  addressCount += 1;
  return `198.18.${addressCount >> 8}.${addressCount & 255}`;
}

async function hmac(key: string | ArrayBuffer, message: string): Promise<ArrayBuffer> {
  const raw = typeof key === "string" ? new TextEncoder().encode(key) : key;
  const imported = await crypto.subtle.importKey(
    "raw",
    raw,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  return crypto.subtle.sign("HMAC", imported, new TextEncoder().encode(message));
}

function hex(bytes: ArrayBuffer): string {
  return Array.from(new Uint8Array(bytes), (b) => b.toString(16).padStart(2, "0")).join("");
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

  it("refuses a sixteenth guess at one account, from however many networks", async () => {
    const target = email();
    const tries = Array.from({ length: 15 }, () =>
      authRequest("/sign-in/email", address(), { email: target, password: "guess" }),
    );
    expect(await statuses(tries)).toEqual(Array(15).fill(null));

    // better-auth lowercases an email before it looks the account up, so a
    // different spelling is a guess at the same account.
    const respelled = authRequest("/sign-in/email", address(), {
      email: ` ${target.toUpperCase()} `,
      password: "guess",
    });
    expect((await limitAuthRequest(respelled))?.status).toBe(429);
  });

  it("holds one network to five guesses at an account, and leaves the owner the rest", async () => {
    const target = email();
    const attacker = address();
    const guesses = Array.from({ length: 10 }, () =>
      authRequest("/sign-in/email", attacker, { email: target, password: "guess" }),
    );
    expect(await statuses(guesses)).toEqual([...Array(5).fill(null), ...Array(5).fill(429)]);

    // Only the five guesses let through count against the account, so the
    // owner has the other ten, from as many networks as they sign in from.
    const homes = [address(), address()];
    const owner = Array.from({ length: 10 }, (_, i) =>
      authRequest("/sign-in/email", homes[i % 2]!, {
        email: target,
        password: "right",
      }),
    );
    expect(await statuses(owner)).toEqual(Array(10).fill(null));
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
    const homes = [address(), address(), address()];
    const owner = Array.from({ length: 15 }, (_, i) =>
      authRequest("/sign-in/email", homes[i % 3]!, { email: target, password: "right" }),
    );
    expect(await statuses(owner)).toEqual(Array(15).fill(null));
  });

  it("holds an IPv6 /48 to five guesses at an account, however many /64s it uses", async () => {
    const target = email();
    const guesses = ["2001:db8:77:1::1", "2001:db8:77:2::1", "2001:db8:77:ff::1"].flatMap((ip) =>
      Array.from({ length: 5 }, () =>
        authRequest("/sign-in/email", ip, { email: target, password: "guess" }),
      ),
    );
    expect(await statuses(guesses)).toEqual([...Array(5).fill(null), ...Array(10).fill(429)]);

    const homes = [address(), address()];
    const owner = Array.from({ length: 10 }, (_, i) =>
      authRequest("/sign-in/email", homes[i % 2]!, { email: target, password: "right" }),
    );
    expect(await statuses(owner)).toEqual(Array(10).fill(null));
  });

  it("takes a sign-in only as JSON, so the account it names is always counted", async () => {
    const target = email();
    const form = new Request("http://localhost:5173/api/auth/sign-in/email", {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        "CF-Connecting-IP": address(),
      },
      body: new URLSearchParams({ email: target, password: "guess" }).toString(),
    });
    const refused = await limitAuthRequest(form);
    expect(refused?.status).toBe(415);
    expect(await refused?.json()).toMatchObject({ code: "UNSUPPORTED_MEDIA_TYPE" });

    const plain = new Request("http://localhost:5173/api/auth/sign-in/email", {
      method: "POST",
      headers: { "CF-Connecting-IP": address() },
      body: JSON.stringify({ email: target, password: "guess" }),
    });
    expect((await limitAuthRequest(plain))?.status).toBe(415);

    const charset = new Request("http://localhost:5173/api/auth/sign-in/email", {
      method: "POST",
      headers: { "content-type": "Application/JSON; charset=utf-8", "CF-Connecting-IP": address() },
      body: JSON.stringify({ email: target, password: "guess" }),
    });
    expect((await limitAuthRequest(charset))?.status ?? null).toBeNull();
  });

  it("refuses a sign-in body past 8 KiB without reading the rest", async () => {
    const large = authRequest("/sign-in/email", address(), {
      email: email(),
      password: "guess",
      padding: "x".repeat(8 * 1024),
    });
    const refused = await limitAuthRequest(large);
    expect(refused?.status).toBe(413);
    // better-auth can still read the original.
    expect(large.bodyUsed).toBe(false);
  });

  it("hands the limiter a keyed hash of the email, never the email", async () => {
    const target = email();
    const limit = vi.spyOn(env.AUTH_ACCOUNT_RATE_LIMITER, "limit");
    try {
      await limitAuthRequest(
        authRequest("/sign-in/email", address(), { email: target, password: "guess" }),
      );
      const key = limit.mock.calls[0]?.[0].key ?? "";
      // An HMAC under a key derived from the secret with a fixed label, never
      // the plain hash a dictionary reverses or an HMAC under the secret itself,
      // which better-auth signs its cookies with.
      const derived = await hmac(env.AUTH_SECRET, "awbrn:auth-rate-limit:v1");
      expect(key).toBe(`account:${hex(await hmac(derived, target))}`);
      expect(key).not.toBe(`account:${hex(await hmac(env.AUTH_SECRET, target))}`);
    } finally {
      limit.mockRestore();
    }
  });

  it("counts an IPv6 /64 as one network for sign-ups", async () => {
    const tries = [
      authRequest("/sign-up/email", "2001:db8:5:1::1", {}),
      authRequest("/sign-up/email", "2001:db8:5:1::2", {}),
      authRequest("/sign-up/email", "2001:0DB8:0005:0001:ffff:1:2:3", {}),
      authRequest("/sign-up/email", "2001:db8:5:1:aaaa::9", {}),
      authRequest("/sign-up/email", "2001:db8:5:1:bbbb::9", {}),
      authRequest("/sign-up/email", "2001:db8:5:1:cccc::9", {}),
    ];
    expect(await statuses(tries)).toEqual([null, null, null, null, null, 429]);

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

  it("leaves signing out and every GET alone", async () => {
    const ip = address();
    const requests = Array.from({ length: 30 }, (_, i) =>
      i % 2
        ? authRequest("/sign-out", ip)
        : new Request("http://localhost:5173/api/auth/sign-in/email", {
            headers: { "CF-Connecting-IP": ip },
          }),
    );
    expect(await statuses(requests)).toEqual(Array(30).fill(null));
  });

  it("guards the /api/auth route", async () => {
    const ip = address();
    const post = Route.options.server?.handlers as unknown as {
      POST: (input: { request: Request }) => Promise<Response>;
    };
    for (let i = 0; i < 5; i += 1) {
      await post.POST({ request: authRequest("/sign-up/email", ip, { email: email() }) });
    }
    const refused = await post.POST({
      request: authRequest("/sign-up/email", ip, { email: email() }),
    });
    expect(refused.status).toBe(429);
  });
});

describe("widen", () => {
  it("widens an IPv6 /64 to its /48 and leaves every other key alone", () => {
    expect(widen("ip6:2001:db8:0:1::/64")).toBe("ip6:2001:db8:0::/48");
    expect(widen("ip:203.0.113.9")).toBe("ip:203.0.113.9");
    expect(widen("ip:unknown")).toBe("ip:unknown");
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
