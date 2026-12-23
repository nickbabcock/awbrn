import { actorFromRole, type Actor } from "./actor.ts";
import { getAuth } from "./auth.server.ts";
import { isBanned } from "./ban.ts";
import type { Session } from "./session.ts";

export interface SignedIn {
  actor: Actor;
  session: Session;
}

/**
 * The actor a write is checked against.
 *
 * The session cookie is cached for minutes, but a lost role, an ended session
 * or a ban must take effect at once, so all of them are read from the database.
 * A banned user resolves to no actor.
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

/** The actor and the session behind it, read past the cookie cache. */
export async function resolveSignedIn(request: Request): Promise<SignedIn | null> {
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
