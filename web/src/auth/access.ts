import { createAccessControl } from "better-auth/plugins/access";
import { adminAc, defaultStatements } from "better-auth/plugins/admin/access";

/**
 * Every action a role can hold, grouped by what it acts on.
 *
 * The vocabulary is code and not data: a role is a set of these actions, and
 * the only thing the database keeps is which role a user holds. Put an action
 * here before a server function asks for it.
 *
 * `user` and `session` come from the admin plugin and gate what its server
 * calls may do; its HTTP endpoints are closed (see `admin_guard.ts`), so the
 * only way to use them is a server function of ours that logs the act. The
 * three below gate this application.
 */
export const statement = {
  ...defaultStatements,
  /** `rename` is ours. The plugin's `update` also reaches email and the rest. */
  user: [...defaultStatements.user, "rename"],
  map: ["import", "write", "tag", "rank", "edit-any"],
  match: ["void", "view-any"],
  moderation: ["read-log"],
} as const;

export const ac = createAccessControl(statement);

/**
 * What a signed-in player holds.
 *
 * `map:tag` is here because an author tags their own map. It does not say
 * which map: that is what `mapTagGrant` decides, and `map:edit-any` is the
 * action that reaches past ownership. `map:write` is the same shape: everybody
 * may draw a map, and `mapEditGrant` decides whose map they may draw over.
 */
const userRole = ac.newRole({
  user: [],
  session: [],
  map: ["import", "write", "tag"],
  match: [],
  moderation: [],
});

/**
 * What a moderator adds: curation of the catalog, and the abuse tools.
 *
 * Banning is the one plugin action held, because `banUserFn` calls the plugin
 * to do it. Listing users or their sessions is left out: those return every
 * email, IP and user agent, and no screen of ours needs them.
 */
const moderatorRole = ac.newRole({
  user: ["ban", "rename"],
  session: [],
  map: ["import", "write", "tag", "rank", "edit-any"],
  match: ["void", "view-any"],
  moderation: ["read-log"],
});

/** Everything a moderator holds, plus the rest of the admin plugin. */
const adminRole = ac.newRole({
  ...adminAc.statements,
  user: [...adminAc.statements.user, "rename"],
  map: ["import", "write", "tag", "rank", "edit-any"],
  match: ["void", "view-any"],
  moderation: ["read-log"],
});

export const ROLES = {
  user: userRole,
  moderator: moderatorRole,
  admin: adminRole,
} as const;

export const ROLE_NAMES = ["user", "moderator", "admin"] as const;

export type RoleName = (typeof ROLE_NAMES)[number];

/** The role a user holds when the column is empty. */
export const DEFAULT_ROLE: RoleName = "user";

/**
 * The roles the admin plugin treats as staff.
 *
 * The plugin reads this only to refuse impersonating one of them. What a role
 * may do is decided by `ROLES`, and who it may do it to by `outranks`.
 */
export const ADMIN_ROLES: RoleName[] = ["admin", "moderator"];

/** A set of actions to ask about, such as `{ map: ["rank"] }`. */
export type Permissions = {
  readonly [Resource in keyof typeof statement]?: readonly (typeof statement)[Resource][number][];
};

export function isRoleName(value: string): value is RoleName {
  return (ROLE_NAMES as readonly string[]).includes(value);
}

/**
 * Whether a role column allows every action named here.
 *
 * The column holds a comma separated list, which is the shape the admin
 * plugin writes and reads. A user holding more than one role passes when any
 * one of them passes, so roles add and never subtract.
 */
export function roleAllows(role: string | null | undefined, permissions: Permissions): boolean {
  const held = (role ?? DEFAULT_ROLE).split(",");
  return held.some((name) => {
    const trimmed = name.trim();
    return isRoleName(trimmed) && ROLES[trimmed].authorize(permissions).success;
  });
}

/**
 * How far up the staff a role stands. A role not in the vocabulary stands
 * with players: it holds nothing, so it guards nothing either.
 */
const ROLE_RANK: Record<RoleName, number> = { user: 0, moderator: 1, admin: 2 };

/** The rank of a role column, which is the highest of the roles it holds. */
export function roleRank(role: string | null | undefined): number {
  const held = (role ?? DEFAULT_ROLE).split(",");
  return Math.max(
    ...held.map((name) => {
      const trimmed = name.trim();
      return isRoleName(trimmed) ? ROLE_RANK[trimmed] : 0;
    }),
  );
}

/**
 * Whether one role column stands above another.
 *
 * Staff act only on those below them: a moderator bans players and not other
 * moderators, and an admin is out of reach of everyone here. Equal ranks do
 * not outrank each other, which also keeps everyone from acting on themselves.
 * The ones at the top are changed with database access, on purpose: a stolen
 * staff account then cannot lock the rest of the staff out.
 */
export function outranks(
  actorRole: string | null | undefined,
  targetRole: string | null | undefined,
): boolean {
  return roleRank(actorRole) > roleRank(targetRole);
}

/**
 * Whether a role column may hand out a role: only one at or below its own.
 * An admin may make another admin; nobody makes someone above themselves.
 */
export function mayGrant(
  actorRole: string | null | undefined,
  grantedRole: string | null | undefined,
): boolean {
  return roleRank(grantedRole) <= roleRank(actorRole);
}
