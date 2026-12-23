import { env } from "cloudflare:workers";
import { makeSignature } from "better-auth/crypto";
import { expect } from "vitest";
import { getAuth } from "#/auth/auth.server.ts";
import { SOCKET_SESSION_ENDED, type SocketSession } from "#/auth/socket_session.ts";

export interface SignedInSession {
  userId: string;
  sessionId: string;
  token: string;
  cookie: string;
}

/**
 * A new user, signed in. The cookies hold the session's token and the copy of
 * the session that the site believes for minutes.
 *
 * The user is written directly, because hashing a password for a sign-up takes
 * tens of milliseconds.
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

export function headersOf(session: { cookie: string }): Headers {
  return new Headers({ cookie: session.cookie });
}

/** What a socket keeps of its session, for one opened without an upgrade. */
export function socketSession(sessionId = "session"): SocketSession {
  return { sessionId };
}

/** The upgrade was answered with a socket that closes at once, saying the session ended. */
export async function expectSignedOut(response: Response): Promise<void> {
  expect(response.status).toBe(101);
  const ws = response.webSocket!;
  const messages: unknown[] = [];
  const closed = new Promise<number>((resolve) => {
    ws.addEventListener("message", (event) => messages.push(event.data));
    ws.addEventListener("close", (event) => resolve(event.code));
  });
  ws.accept();
  expect(await closed).toBe(SOCKET_SESSION_ENDED);
  expect(messages).toEqual([]);
}
