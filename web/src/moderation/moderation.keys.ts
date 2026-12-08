import type { ModerationLogRequest } from "./schemas.ts";

export const moderationKeys = {
  all: ["moderation"] as const,
  log: (request: ModerationLogRequest = {}) => [...moderationKeys.all, "log", request] as const,
  logPages: (actorUserId: string | null) =>
    [...moderationKeys.all, "log-pages", actorUserId] as const,
  players: (query: string) => [...moderationKeys.all, "players", query] as const,
  player: (userId: string) => [...moderationKeys.all, "player", userId] as const,
  record: (userId: string) => [...moderationKeys.all, "record", userId] as const,
  match: (matchId: string) => [...moderationKeys.all, "match", matchId] as const,
};
