import { env } from "cloudflare:workers";
import { describe, expect, expectTypeOf, it } from "vitest";
import type { getSessionFn } from "./auth.functions.ts";
import { getAuth, getRequestSession, readClientSession } from "./auth.server.ts";
import { toClientSession, type ClientSession } from "./session.ts";

const USER_AGENT = "SessionPayloadProbe/1.0";
const IP_ADDRESS = "203.0.113.77";

const PASSWORD = "correct-horse-battery";

/**
 * The headers a browser's request arrives with. The address goes in both
 * headers better-auth may be told to read it from, so the session records it
 * whichever one the configuration names.
 */
const BROWSER = {
  "cf-connecting-ip": IP_ADDRESS,
  "user-agent": USER_AGENT,
  "x-forwarded-for": IP_ADDRESS,
};

/** A POST to one of better-auth's endpoints, as the sign-in page sends it. */
function authPost(path: string, body: object): Promise<Response> {
  return getAuth().handler(
    new Request(new URL(`/api/auth${path}`, env.AUTH_URL), {
      method: "POST",
      headers: { ...BROWSER, "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
  );
}

/** The cookies a browser keeps from a response, as it sends them back. */
function cookiesFrom(response: Response): string {
  return response.headers
    .getSetCookie()
    .map((value) => value.split(";")[0]!)
    .join("; ");
}

/**
 * A request from a player who signed up through the site's own endpoint, as a
 * browser would, so the session better-auth stores carries a token, an IP
 * address and a user agent for a page to leak.
 */
async function signedUpRequest(): Promise<{
  email: string;
  request: Request;
  signUp: Record<string, unknown>;
  userId: string;
}> {
  const email = `payload-${crypto.randomUUID()}@example.com`;
  const response = await authPost("/sign-up/email", { email, name: "Payload", password: PASSWORD });
  expect(response.status).toBe(200);
  const signUp: Record<string, unknown> & { user: { id: string } } = await response.json();
  return {
    email,
    request: new Request(env.AUTH_URL, { headers: { ...BROWSER, cookie: cookiesFrom(response) } }),
    signUp,
    userId: signUp.user.id,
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
    const ipAddress = session!.session.ipAddress;
    expect(token).toBeTruthy();
    expect(ipAddress).toBeTruthy();
    expect(session!.session.userAgent).toBe(USER_AGENT);
    expect(session!.user.email).toBe(email);

    const client = await readClientSession(request);

    expect(client).toStrictEqual({ user: { id: userId, name: "Payload", role: "user" } });
    expect(Object.keys(client!)).toEqual(["user"]);
    expect(Object.keys(client!.user).sort()).toEqual(["id", "name", "role"]);
    const serialized = JSON.stringify(client);
    for (const secret of [token, ipAddress!, USER_AGENT, email]) {
      expect(serialized).not.toContain(secret);
    }
  });

  // The cookie signs the browser in, so the token in the answer is only a
  // copy for scripts to read.
  it("leaves the token out of the sign-up and sign-in answers", async () => {
    const { email, request, signUp } = await signedUpRequest();
    expect(signUp).not.toHaveProperty("token");
    expect(JSON.stringify(signUp)).not.toContain((await getRequestSession(request))!.session.token);

    const response = await authPost("/sign-in/email", { email, password: PASSWORD });
    expect(response.status).toBe(200);
    const signIn: Record<string, unknown> = await response.json();
    expect(signIn).not.toHaveProperty("token");
    expect(signIn).toHaveProperty("user");

    // The cookie that answer set still signs the next request in.
    const signedIn = await getRequestSession(
      new Request(env.AUTH_URL, { headers: { ...BROWSER, cookie: cookiesFrom(response) } }),
    );
    expect(signedIn?.user.email).toBe(email);
    expect(JSON.stringify(signIn)).not.toContain(signedIn!.session.token);
  });

  // Revoking the other sessions opens a new one, and its token comes back in
  // the answer the same way.
  it("leaves the token out of a password change that opens a new session", async () => {
    const { email, request } = await signedUpRequest();
    const cookie = request.headers.get("cookie")!;
    const response = await getAuth().handler(
      new Request(new URL("/api/auth/change-password", env.AUTH_URL), {
        method: "POST",
        // A signed-in POST must name its origin, as a browser's does.
        headers: {
          ...BROWSER,
          cookie,
          "content-type": "application/json",
          origin: new URL(env.AUTH_URL).origin,
        },
        body: JSON.stringify({
          currentPassword: PASSWORD,
          newPassword: "another-horse-battery",
          revokeOtherSessions: true,
        }),
      }),
    );
    expect(response.status).toBe(200);
    const answer: Record<string, unknown> = await response.json();
    expect(answer).not.toHaveProperty("token");
    expect(answer).toHaveProperty("user");

    const signedIn = await getRequestSession(
      new Request(env.AUTH_URL, { headers: { ...BROWSER, cookie: cookiesFrom(response) } }),
    );
    expect(signedIn?.user.email).toBe(email);
    expect(JSON.stringify(answer)).not.toContain(signedIn!.session.token);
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
