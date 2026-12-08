import { queryOptions } from "@tanstack/react-query";
import {
  findPlayersForModerationFn,
  getPlayerForModerationFn,
  listModerationActionsFn,
} from "./moderation.functions.ts";
import { moderationKeys } from "./moderation.keys.ts";
import type { ModerationLogRequest } from "./schemas.ts";

export function moderationLogQueryOptions(request: ModerationLogRequest = {}) {
  return queryOptions({
    queryKey: moderationKeys.log(request),
    queryFn: () => listModerationActionsFn({ data: request }),
  });
}

export function moderationPlayersQueryOptions(query: string) {
  return queryOptions({
    queryKey: moderationKeys.players(query),
    queryFn: () => findPlayersForModerationFn({ data: { query } }),
  });
}

export function moderationPlayerQueryOptions(userId: string) {
  return queryOptions({
    queryKey: moderationKeys.player(userId),
    queryFn: () => getPlayerForModerationFn({ data: { userId } }),
  });
}
