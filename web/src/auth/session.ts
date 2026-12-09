import type { Auth, BetterAuthOptions } from "better-auth/types";

type BaseSession = Auth<BetterAuthOptions>["$Infer"]["Session"];

/**
 * The session, with the fields the admin plugin puts on the user.
 *
 * `getAuth` is typed against the generic options so that type checking stays
 * cheap, which means the plugin's fields are named here rather than read off
 * the configuration. They are optional because a session that predates the
 * plugin carries none of them.
 */
export interface Session extends BaseSession {
  user: BaseSession["user"] & {
    role?: string | null;
    banned?: boolean | null;
    banReason?: string | null;
    banExpires?: Date | string | null;
  };
}

/**
 * What page code knows about whoever is signed in.
 *
 * This is the only session the browser receives. The session query is loaded
 * on every page, so whatever it returns is serialized into the HTML of every
 * server-rendered document as well as handed to scripts. better-auth's session
 * carries the session token, the IP address and user agent it was opened from,
 * the account's email, and the ban record, and none of it is page code's
 * business. Pages draw from the id, the display name and the role, and the
 * role only decides which buttons to draw: every write reads its own actor
 * from the database.
 *
 * A field belongs here only when a page reads it. Server code keeps reading
 * the whole `Session` with `getRequestSession`.
 */
export interface ClientSession {
  user: {
    id: string;
    name: string;
    role: string | null;
  };
}

/**
 * Narrows the session to what a page may see.
 *
 * Each field is copied by name rather than the user spread and pruned, so a
 * field better-auth or a plugin adds later stays on the server until someone
 * names it here.
 */
export function toClientSession(session: Session | null | undefined): ClientSession | null {
  if (!session) return null;
  const { id, name, role } = session.user;
  return { user: { id, name, role: role ?? null } };
}
