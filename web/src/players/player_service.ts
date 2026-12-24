import { exports } from "cloudflare:workers";

import type { PlayerDurableObject } from "./player_durable_object.ts";

export type PlayerStub = DurableObjectStub<PlayerDurableObject>;

export function playerDurableObjectName(userId: string): string {
  return `player:${userId}`;
}

/**
 * The object that speaks for one player.
 *
 * The name is derived from the player's own id, so there is no table to keep
 * and no lookup to make: any worker holding a checked session can reach the
 * right object straight away.
 */
export function getPlayerStub(userId: string): PlayerStub {
  return exports.PlayerDurableObject.getByName(playerDurableObjectName(userId));
}
