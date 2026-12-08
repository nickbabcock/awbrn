import type { Actor } from "#/auth/actor.ts";

/**
 * Why an act on a map is allowed, or null when it is not.
 *
 * The reason is carried rather than a plain yes, because a moderator editing
 * somebody else's map should not be shown the same button as its author. A
 * screen that draws "Retag" for an author draws "Retag as moderator" for a
 * moderator, and asks that moderator for a reason.
 */
export type MapGrant = "owner" | "moderator" | null;

export interface MapOwnership {
  authorUserId: string | null;
}

/**
 * Who may change the tags on a map: its author, or a moderator.
 *
 * Ownership is read first. An author who is also a moderator gets `owner`,
 * so the map they wrote does not ask them for a moderation reason.
 */
export function mapTagGrant(map: MapOwnership, actor: Actor | null): MapGrant {
  if (actor === null) return null;
  if (map.authorUserId !== null && map.authorUserId === actor.userId) {
    return actor.can({ map: ["tag"] }) ? "owner" : null;
  }
  return actor.can({ map: ["tag", "edit-any"] }) ? "moderator" : null;
}

/**
 * Who may write a new revision of a map: its author alone.
 *
 * Everybody else, moderators included, gets no grant, and the screen offers
 * them a fork instead. That is not a lesser act: a fork keeps the map they
 * started from intact, and gives them one of their own to answer for.
 */
export function mapEditGrant(map: MapOwnership, actor: Actor | null): MapGrant {
  if (actor === null) return null;
  if (map.authorUserId !== null && map.authorUserId === actor.userId) {
    return actor.can({ map: ["write"] }) ? "owner" : null;
  }
  return null;
}

/**
 * Who may rank a map revision: a moderator, and never its author.
 *
 * A rank is this site's judgment of a map and feeds the board a player
 * picks from, so an author ranking their own work is the one case the rule
 * exists to stop. Ownership is read before the role, and the role cannot
 * reach past it: a moderator who wrote the map is refused the same as
 * anybody else who wrote it. There is no `owner` grant here, because there
 * is no act an owner may do.
 */
export function mapRankGrant(map: MapOwnership, actor: Actor | null): MapGrant {
  if (actor === null) return null;
  if (map.authorUserId !== null && map.authorUserId === actor.userId) return null;
  return actor.can({ map: ["rank"] }) ? "moderator" : null;
}

/**
 * Who may take a map out of the catalog, or put it back: a moderator.
 *
 * Hiding is for a map whose name or author line should not be on a public
 * page. Its author keeps it hidden or not at a moderator's word, so there is
 * no `owner` grant: an author who wants a map gone asks, and the asking is
 * what the record is for.
 */
export function mapHideGrant(actor: Actor | null): MapGrant {
  if (actor === null) return null;
  return actor.can({ map: ["edit-any"] }) ? "moderator" : null;
}
