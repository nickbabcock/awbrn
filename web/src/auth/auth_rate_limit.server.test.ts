import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import { getAuth } from "./auth.server.ts";
import { limitAuthCall } from "./auth_rate_limit.server.ts";

// These spend the real local limiters from cloudflare.config.ts, whose counts last for
// the file, so every test takes addresses and emails of its own.
let networks = 0;

const ipv4 = () => `198.18.0.${++networks}`;

/** Three addresses in different /64s of one /48. */
const ipv6Site = () => {
  const site = (++networks).toString(16);
  return [`2001:db8:${site}:1::1`, `2001:db8:${site}:2::1`, `2001:db8:${site}:ff::1`];
};

const email = () => `limit-${crypto.randomUUID()}@example.com`;

const times = <T>(count: number, make: (index: number) => T): T[] =>
  Array.from({ length: count }, (_, index) => make(index));

interface Try {
  path?: string;
  ip: string;
  email?: string;
}

/** How each try came out, in order: "ok", or the refusal's status. */
async function outcomes(tries: Try[]): Promise<(string | number)[]> {
  const out: (string | number)[] = [];
  for (const { path = "/sign-in/email", ip, email } of tries) {
    const request = new Request("http://localhost:5173/", { headers: { "CF-Connecting-IP": ip } });
    out.push(
      await limitAuthCall(path, { email }, request).then(
        () => "ok",
        (error: { statusCode: number }) => error.statusCode,
      ),
    );
  }
  return out;
}

const taken = (ok: number, refused: number) => [
  ...times(ok, () => "ok"),
  ...times(refused, () => 429),
];

afterEach(() => {
  vi.restoreAllMocks();
});

// The local limiters' windows turn over on the minute, and a test caught across
// one counts too few tries. Its retry starts in a fresh window.
describe("limitAuthCall", { retry: 1 }, () => {
  it("lets a network try ten sign-ins, and spends no account's tries on the rest", async () => {
    const ip = ipv4();
    const target = email();
    expect(await outcomes(times(10, () => ({ ip, email: email() })))).toEqual(taken(10, 0));
    expect(await outcomes(times(5, () => ({ ip, email: target })))).toEqual(taken(0, 5));

    const homes = [ipv4(), ipv4(), ipv4()];
    const owner = times(15, (n) => ({ ip: homes[n % 3]!, email: target }));
    expect(await outcomes(owner)).toEqual(taken(15, 0));
  });

  it("lets an account be tried fifteen times from everywhere, however it is spelled", async () => {
    const target = email();
    const spellings = [target, ` ${target.toUpperCase()} `];
    const guesses = times(16, (n) => ({ ip: ipv4(), email: spellings[n % 2] }));
    expect(await outcomes(guesses)).toEqual(taken(15, 1));
  });

  it.each([
    ["one address", () => [ipv4()]],
    ["an IPv6 /48", ipv6Site],
  ])("lets %s try an account five times, and leaves its owner the rest", async (_, attacker) => {
    const target = email();
    const ips = attacker();
    const guesses = times(9, (n) => ({ ip: ips[n % ips.length]!, email: target }));
    expect(await outcomes(guesses)).toEqual(taken(5, 4));

    const homes = [ipv4(), ipv4()];
    const owner = times(10, (n) => ({ ip: homes[n % 2]!, email: target }));
    expect(await outcomes(owner)).toEqual(taken(10, 0));
  });

  it("lets an IPv6 /64 sign up five times, whichever of its addresses it uses", async () => {
    const [home, neighbor] = ipv6Site();
    const signUps = times(6, (n) => ({ path: "/sign-up/email", ip: `${home}${n}` }));
    expect(await outcomes(signUps)).toEqual(taken(5, 1));
    expect(await outcomes([{ path: "/sign-up/email", ip: neighbor! }])).toEqual(["ok"]);
  });

  it("shares five tries across the endpoints that check a password, and leaves the rest alone", async () => {
    const ip = ipv4();
    const paths = [
      "/change-password",
      "/verify-password",
      "/change-email",
      "/reset-password",
      "/request-password-reset",
      "/delete-user",
      "/send-verification-email",
    ];
    expect(await outcomes(paths.map((path) => ({ path, ip })))).toEqual(taken(5, 2));
    expect(await outcomes([{ path: "/sign-out", ip }])).toEqual(["ok"]);
  });

  it("hands the limiter a hash of the email, never the email", async () => {
    const limit = vi.spyOn(env.AUTH_ACCOUNT_RATE_LIMITER, "limit");
    await outcomes([{ ip: ipv4(), email: email() }]);
    expect(limit).toHaveBeenCalledExactlyOnceWith({
      key: expect.stringMatching(/^account:[0-9a-f]{64}$/),
    });
  });
});

describe("the auth handler", { retry: 1 }, () => {
  it("refuses a sign-in over the limit, sent as JSON or as a form", async () => {
    const ip = ipv4();
    const fields = { email: email(), password: "guess" };
    await outcomes(times(5, () => ({ ip, email: fields.email })));

    for (const body of [JSON.stringify(fields), new URLSearchParams(fields)]) {
      const refused = await getAuth().handler(
        new Request("http://localhost:5173/api/auth/sign-in/email", {
          method: "POST",
          headers: {
            "CF-Connecting-IP": ip,
            Origin: "http://localhost:5173",
            ...(typeof body === "string" && { "Content-Type": "application/json" }),
          },
          body,
        }),
      );
      expect(refused.status).toBe(429);
      expect(refused.headers.get("Retry-After")).toBe("60");
      expect(await refused.json()).toEqual({
        code: "TOO_MANY_REQUESTS",
        message: "Too many tries. Wait a minute and try again.",
      });
    }
  });
});
