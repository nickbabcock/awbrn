import { env } from "cloudflare:workers";
import { describe, expect, expectTypeOf, it } from "vitest";
import type { getSessionFn } from "./auth.functions.ts";
import { getAuth, getRequestSession, readClientSession } from "./auth.server.ts";
import { toClientSession, type ClientSession } from "./session.ts";

const USER_AGENT = "SessionPayloadProbe/1.0";
const IP_ADDRESS = "203.0.113.77";

/**
 * A request from a player who signed up through the site's own endpoint, as a
 * browser would, so the session better-auth stores carries a token, an IP
 * address and a user agent for a page to leak.
 */
async function signedUpRequest(): Promise<{ email: string; request: Request; userId: string }> {
  const email = `payload-${crypto.randomUUID()}@example.com`;
  const headers = { "user-agent": USER_AGENT, "x-forwarded-for": IP_ADDRESS };
  const response = await getAuth().handler(
    new Request(new URL("/api/auth/sign-up/email", env.AUTH_URL), {
      method: "POST",
      headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify({ email, name: "Payload", password: "correct-horse-battery" }),
    }),
  );
  expect(response.status).toBe(200);
  const body: { user: { id: string } } = await response.json();
  const cookie = response.headers
    .getSetCookie()
    .map((value) => value.split(";")[0]!)
    .join("; ");
  return {
    email,
    request: new Request(env.AUTH_URL, { headers: { ...headers, cookie } }),
    userId: body.user.id,
  };
}

describe("the session page code receives", () => {
  // The root loader reads it on every page, and the query cache it lands in
  // is serialized into the HTML of every server-rendered document.
  it("names the user's id, name and role and nothing else", async () => {
    const { email, request, userId } = await signedUpRequest();
    // What the server holds has what must not leave it, so the absences
    // below are absences and not a session that never had them.
    const session = await getRequestSession(request);
    const token = session!.session.token;
    expect(token).toBeTruthy();
    expect(session!.session.ipAddress).toBe(IP_ADDRESS);
    expect(session!.session.userAgent).toBe(USER_AGENT);
    expect(session!.user.email).toBe(email);

    const client = await readClientSession(request);

    expect(client).toStrictEqual({ user: { id: userId, name: "Payload", role: "user" } });
    expect(Object.keys(client!)).toEqual(["user"]);
    expect(Object.keys(client!.user).sort()).toEqual(["id", "name", "role"]);
    const serialized = JSON.stringify(client);
    for (const secret of [token, IP_ADDRESS, USER_AGENT, email]) {
      expect(serialized).not.toContain(secret);
    }
  });

  it("is null when nobody is signed in", async () => {
    expect(await readClientSession(new Request(env.AUTH_URL))).toBeNull();
    expect(toClientSession(null)).toBeNull();
    expect(toClientSession(undefined)).toBeNull();
  });

  // A server function that returned better-auth's session would still satisfy
  // `ClientSession`, which names fewer fields than that session has, so the
  // type has to be pinned exactly: `tsc` fails this file if it widens.
  it("is the client session type exactly", () => {
    expectTypeOf<Awaited<ReturnType<typeof getSessionFn>>>().toEqualTypeOf<ClientSession | null>();
  });
});
