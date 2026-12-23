import type { RankedPool } from "#/matches/schemas.ts";

export type MatchmakerStub = DurableObjectStub<
  import("./matchmaker_durable_object.ts").MatchmakerDurableObject
>;

export function matchmakerDurableObjectName(pool: RankedPool): string {
  return `matchmaker:${pool}`;
}

export function getMatchmakerStub(
  binding: DurableObjectNamespace<import("./matchmaker_durable_object.ts").MatchmakerDurableObject>,
  pool: RankedPool,
): MatchmakerStub {
  return binding.getByName(matchmakerDurableObjectName(pool));
}
