import type { Permissions } from "#/auth/access.ts";
import type { Actor } from "#/auth/actor.ts";

/**
 * What opens the moderation console: the power to ban.
 *
 * Moderators and admins hold it and players do not. The console's reads ask
 * for it too, so a player who finds the address gets a 403 from every server
 * function behind it, and the route answers them with a page that is not
 * there.
 */
export const MODERATION_CONSOLE_PERMISSIONS = { user: ["ban"] } as const satisfies Permissions;

export function mayOpenModerationConsole(actor: Actor | null | undefined): boolean {
  return actor?.can(MODERATION_CONSOLE_PERMISSIONS) ?? false;
}
