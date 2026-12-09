import { actorFromRole, type Actor } from "./actor.ts";
import { getAuth } from "./auth.server.ts";
import { isBanned } from "./ban.ts";
import type { Session } from "./session.ts";

/** Somebody signed in right now, and the session that says so. */
export interface SignedIn {
  actor: Actor;
  /** The session as the database holds it, not as a cookie last cached it. */
  session: Session;
}

/**
 * The actor a write is checked against.
 *
 * The session and the role are read from the database rather than from the
 * session cookie, because the cookie is cached for minutes, and a role that
 * was taken away, a session that was signed out or revoked, or a ban must
 * stop working at once. A banned user resolves to no actor at all, so a ban
 * closes every write in one place instead of one check for each.
 */
export async function requireActor(request: Request): Promise<Actor> {
  const actor = await resolveActor(request);
  if (!actor) throw new Response("Unauthorized", { status: 401 });
  return actor;
}

/**
 * The same actor, for a read that anonymous visitors are also allowed.
 *
 * A banned user resolves to null rather than to an error, so a ban takes
 * away what a role granted and leaves what everyone can see.
 */
export async function resolveActor(request: Request): Promise<Actor | null> {
  return (await resolveSignedIn(request))?.actor ?? null;
}

/**
 * The actor and the session behind it, read past the cookie cache.
 *
 * A socket is opened through this check as well as a write: a socket outlives
 * the request that opened it, so it keeps the session it was opened under,
 * and ending that session is what closes it.
 */
export async function resolveSignedIn(request: Request): Promise<SignedIn | null> {
  // One read of the session row with its user, the read the cache saves: a
  // deleted or expired session comes back null, and the user's role and ban
  // come back as they stand now.
  const session = (await getAuth().api.getSession({
    headers: request.headers,
    query: { disableCookieCache: true },
  })) as Session | null;
  if (!session) return null;

  const { user } = session;
  const banExpires =
    typeof user.banExpires === "string" ? new Date(user.banExpires) : user.banExpires;
  if (isBanned(user.banned, banExpires)) return null;

  return { actor: actorFromRole(user.id, user.role), session };
}
