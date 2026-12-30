import { exports } from "cloudflare:workers";
import type { RankedPool } from "#/matches/schemas.ts";

export type MatchmakerStub = DurableObjectStub<
  import("./matchmaker_durable_object.ts").MatchmakerDurableObject
>;

export function matchmakerDurableObjectName(pool: RankedPool): string {
  return `matchmaker:${pool}`;
}

export function getMatchmakerStub(pool: RankedPool): MatchmakerStub {
  return exports.MatchmakerDurableObject.getByName(matchmakerDurableObjectName(pool));
}
