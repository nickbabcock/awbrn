import { infiniteQueryOptions, queryOptions } from "@tanstack/react-query";
import { getMatchPlayersFn, getPlayerRecordFn } from "./console_reads.functions.ts";
import {
  findPlayersForModerationFn,
  getPlayerForModerationFn,
  listModerationActionsFn,
} from "./moderation.functions.ts";
import { moderationKeys } from "./moderation.keys.ts";
import { retriesRead } from "./moderation_failure.ts";
import type { ModerationLogCursor, ModerationLogRequest } from "./schemas.ts";

export function moderationLogQueryOptions(request: ModerationLogRequest = {}) {
  return queryOptions({
    queryKey: moderationKeys.log(request),
    retry: retriesRead,
    queryFn: () => listModerationActionsFn({ data: request }),
  });
}

/** The whole log, or one moderator's acts, a page at a time. */
export function moderationLogPagesQueryOptions(actorUserId: string | null) {
  return infiniteQueryOptions({
    queryKey: moderationKeys.logPages(actorUserId),
    retry: retriesRead,
    queryFn: ({ pageParam }) =>
      listModerationActionsFn({
        data: { actorUserId: actorUserId ?? undefined, before: pageParam ?? undefined },
      }),
    initialPageParam: null as ModerationLogCursor | null,
    getNextPageParam: (page): ModerationLogCursor | null => {
      const last = page.actions.at(-1);
      return page.hasOlder && last ? { createdAt: last.createdAt, id: last.id } : null;
    },
  });
}

export function moderationPlayersQueryOptions(query: string) {
  return queryOptions({
    queryKey: moderationKeys.players(query),
    retry: retriesRead,
    queryFn: () => findPlayersForModerationFn({ data: { query } }),
  });
}

export function moderationPlayerQueryOptions(userId: string) {
  return queryOptions({
    queryKey: moderationKeys.player(userId),
    retry: retriesRead,
    queryFn: () => getPlayerForModerationFn({ data: { userId } }),
  });
}

export function moderationRecordQueryOptions(userId: string) {
  return queryOptions({
    queryKey: moderationKeys.record(userId),
    retry: retriesRead,
    queryFn: () => getPlayerRecordFn({ data: { userId } }),
  });
}

export function moderationMatchQueryOptions(matchId: string) {
  return queryOptions({
    queryKey: moderationKeys.match(matchId),
    retry: retriesRead,
    queryFn: () => getMatchPlayersFn({ data: { matchId } }),
  });
}
