import { env } from "cloudflare:workers";
import { describe, expect, expectTypeOf, it, vi } from "vitest";
import type { getSessionFn } from "./auth.functions.ts";
import { getAuth, getRequestSession, readClientSession } from "./auth.server.ts";
import { toClientSession, type ClientSession } from "./session.ts";

const USER_AGENT = "SessionPayloadProbe/1.0";
const IP_ADDRESS = "203.0.113.77";

const PASSWORD = "correct-horse-battery";

// More players sign up here than one address may in a minute.
vi.spyOn(env.AUTH_SIGN_UP_RATE_LIMITER, "limit").mockResolvedValue({ success: true });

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

/** A call to one of better-auth's endpoints from a signed-in page. */
function authFetch(
  path: string,
  cookie: string,
  init: { method?: string; body?: object } = {},
): Promise<Response> {
  const headers: Record<string, string> = {
    ...BROWSER,
    cookie,
    origin: new URL(env.AUTH_URL).origin,
  };
  if (init.body) headers["content-type"] = "application/json";
  return getAuth().handler(
    new Request(new URL(`/api/auth${path}`, env.AUTH_URL), {
      method: init.method ?? "GET",
      headers,
      body: init.body ? JSON.stringify(init.body) : undefined,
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
  name: string;
  cookie: string;
  request: Request;
  signUp: Record<string, unknown>;
  userId: string;
}> {
  const id = crypto.randomUUID();
  const email = `payload-${id}@example.com`;
  const name = `Payload ${id.slice(0, 8)}`;
  const response = await authPost("/sign-up/email", { email, name, password: PASSWORD });
  expect(response.status).toBe(200);
  const signUp: Record<string, unknown> & { user: { id: string } } = await response.json();
  const cookie = cookiesFrom(response);
  return {
    email,
    name,
    cookie,
    request: new Request(env.AUTH_URL, { headers: { ...BROWSER, cookie } }),
    signUp,
    userId: signUp.user.id,
  };
}

describe("the session page code receives", () => {
  // The root loader reads it on every page, and the query cache it lands in
  // is serialized into the HTML of every server-rendered document.
  it("names the user's id, name and role and nothing else", async () => {
    const { email, name, request, userId } = await signedUpRequest();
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

    expect(client).toStrictEqual({ user: { id: userId, name, role: "user" } });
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

// A script injected into any page can call better-auth's endpoints with the
// page's cookie, so their answers are held to what the page itself gets.
// Server code calls the same endpoints through `auth.api` and gets all of it.
describe("better-auth's answers over HTTP", () => {
  it("give get-session the page's view of the session", async () => {
    const { cookie, email, name, request, userId } = await signedUpRequest();
    const session = (await getRequestSession(request))!;
    const { token, ipAddress } = session.session;
    expect(token).toBeTruthy();
    expect(ipAddress).toBeTruthy();
    expect(session.session.userAgent).toBe(USER_AGENT);
    expect(session.user.email).toBe(email);

    const response = await authFetch("/get-session", cookie);
    expect(response.status).toBe(200);
    const text = await response.text();
    expect(JSON.parse(text)).toStrictEqual({ user: { id: userId, name, role: "user" } });
    for (const secret of [token, ipAddress!, USER_AGENT, email]) {
      expect(text).not.toContain(secret);
    }

    // The server's own read of the same endpoint, after the HTTP one, still
    // has every field.
    const again = (await getRequestSession(request))!;
    expect(again.session.token).toBe(token);
    expect(again.session.ipAddress).toBe(ipAddress);
    expect(again.session.userAgent).toBe(USER_AGENT);
    expect(again.user.email).toBe(email);
  });

  it("give get-session null when nobody is signed in", async () => {
    const response = await authFetch("/get-session", "");
    expect(response.status).toBe(200);
    expect(await response.json()).toBeNull();
  });

  it("refuse the session list and session update", async () => {
    const { cookie, request } = await signedUpRequest();
    const { token } = (await getRequestSession(request))!.session;

    for (const [path, method] of [
      ["/list-sessions", "GET"],
      ["/update-session", "POST"],
    ] as const) {
      const response = await authFetch(path, cookie, {
        method,
        body: method === "POST" ? {} : undefined,
      });
      expect(response.status, path).toBe(403);
      expect(await response.text(), path).not.toContain(token);
    }

    // The server still lists them.
    const sessions = await getAuth().api.listSessions({ headers: request.headers });
    expect(sessions.map((session) => session.token)).toContain(token);
  });

  it("leave the token out of a password change that signs other devices out", async () => {
    const { cookie, email } = await signedUpRequest();
    const response = await authFetch("/change-password", cookie, {
      method: "POST",
      body: { currentPassword: PASSWORD, newPassword: `${PASSWORD}-2`, revokeOtherSessions: true },
    });
    expect(response.status).toBe(200);
    const answer: Record<string, unknown> = await response.json();
    expect(answer).not.toHaveProperty("token");
    expect(answer).toHaveProperty("user");

    // The new session's cookie signs the next request in.
    const signedIn = await getRequestSession(
      new Request(env.AUTH_URL, { headers: { ...BROWSER, cookie: cookiesFrom(response) } }),
    );
    expect(signedIn?.user.email).toBe(email);
    expect(JSON.stringify(answer)).not.toContain(signedIn!.session.token);
  });

  it("leave server callers the token", async () => {
    const { email } = await signedUpRequest();
    const signIn = await getAuth().api.signInEmail({
      body: { email, password: PASSWORD },
      headers: new Headers(BROWSER),
    });
    expect(signIn.token).toBeTruthy();
  });
});
