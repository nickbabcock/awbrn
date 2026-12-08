import type { ModerationLogRequest } from "./schemas.ts";

export const moderationKeys = {
  all: ["moderation"] as const,
  log: (request: ModerationLogRequest = {}) => [...moderationKeys.all, "log", request] as const,
  players: (query: string) => [...moderationKeys.all, "players", query] as const,
  player: (userId: string) => [...moderationKeys.all, "player", userId] as const,
};
