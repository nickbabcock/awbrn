import { env } from "cloudflare:workers";
import { makeSignature } from "better-auth/crypto";
import { getAuth } from "#/auth/auth.server.ts";

/** One session of a user, as the cookies a browser would send for it. */
export interface SignedInSession {
  userId: string;
  /** The session row's id, which a socket opened under it keeps. */
  sessionId: string;
  token: string;
  cookie: string;
}

/**
 * A new user, signed in, as the cookies a browser would send: the session's
 * token and the copy of the session the site caches in a cookie, which it
 * then believes for minutes without reading the database again.
 *
 * The user is written directly rather than signed up, because hashing a
 * password costs tens of milliseconds a user and none of these tests is about
 * passwords. A role given is the user's before the copy is made.
 */
export async function signedIn(role?: string): Promise<SignedInSession> {
  const auth = await getAuth().$context;
  const user = await auth.internalAdapter.createUser(
    { email: `signed-in-${crypto.randomUUID()}@example.com`, name: "Signed In" },
    { method: "test" },
  );
  if (role !== undefined) {
    await env.DB.prepare("UPDATE user SET role = ? WHERE id = ?").bind(role, user.id).run();
  }
  return signInAgain(user.id);
}

/** Another session of a user who is already signed in somewhere else. */
export async function signInAgain(userId: string): Promise<SignedInSession> {
  const auth = await getAuth().$context;
  const { id, token } = await auth.internalAdapter.createSession(userId);
  const signed = `${token}.${await makeSignature(token, auth.secret)}`;
  const sessionCookie = `${auth.authCookies.sessionToken.name}=${signed}`;
  const { headers } = await getAuth().api.getSession({
    headers: new Headers({ cookie: sessionCookie }),
    returnHeaders: true,
  });
  const cached = headers.getSetCookie().map((value) => value.split(";")[0]!);
  if (!cached.some((pair) => pair.startsWith(`${auth.authCookies.sessionData.name}=`))) {
    throw new Error("the site cached no copy of the session");
  }
  return { userId, sessionId: id, token, cookie: [sessionCookie, ...cached].join("; ") };
}

/** The headers a request from this session carries. */
export function headersOf(session: { cookie: string }): Headers {
  return new Headers({ cookie: session.cookie });
}
