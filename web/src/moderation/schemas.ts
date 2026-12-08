import { z } from "zod";
import { MODERATION_ID_LENGTH } from "./moderation_id.ts";
import { UserFacingError } from "#/user_facing_error.ts";
import { humanTextSchema } from "#/utils/human_text.ts";

/**
 * Every act a moderator can take, named `subject.verb`.
 *
 * A name here is written to the log and read back on the moderation screen,
 * so a name that is retired stays in the vocabulary: the rows that hold it
 * are still true.
 */
export const MODERATION_ACTIONS = [
  "map.rank",
  "map.retag",
  "map.hide",
  "map.unhide",
  "match.void",
  "match.close",
  "user.ban",
  "user.unban",
  "user.set-role",
] as const;

export const moderationActionSchema = z.enum(MODERATION_ACTIONS);

export type ModerationAction = z.infer<typeof moderationActionSchema>;

/** What a logged act was taken against. */
export const MODERATION_SUBJECTS = ["map", "map_revision", "match", "user"] as const;

export const moderationSubjectSchema = z.enum(MODERATION_SUBJECTS);

export type ModerationSubject = z.infer<typeof moderationSubjectSchema>;

/**
 * What changed, as the act writes it.
 *
 * The shape is free because the moderation screen prints it and nothing
 * branches on it. Write what a person reading the row a year later needs:
 * the value before and the value after.
 */
export type ModerationDetails = Record<string, string | number | boolean | null | string[]>;

export const moderationIdSchema = z
  .string()
  .length(MODERATION_ID_LENGTH)
  .regex(/^[0-9a-z]+$/);

/** The shortest reason that is worth keeping, and the longest worth storing. */
export const MODERATION_REASON_MIN_LENGTH = 3;
export const MODERATION_REASON_MAX_LENGTH = 500;

export const moderationReasonSchema = z
  .string({ error: "give a reason" })
  .trim()
  .min(
    MODERATION_REASON_MIN_LENGTH,
    `a reason is at least ${MODERATION_REASON_MIN_LENGTH} characters`,
  )
  .max(
    MODERATION_REASON_MAX_LENGTH,
    `a reason is at most ${MODERATION_REASON_MAX_LENGTH} characters`,
  );

/** The bounds of a reason a player is shown. */
export const PUBLIC_MODERATION_REASON_MIN_LENGTH = 3;
export const PUBLIC_MODERATION_REASON_MAX_LENGTH = 200;

/**
 * What a player is told when a moderator voids their match or bans them.
 *
 * The player reads it, so it is held to the rules of other text people read
 * once the length is right.
 */
export const publicModerationReasonSchema = z
  .string({ error: "give a public reason" })
  .trim()
  .min(
    PUBLIC_MODERATION_REASON_MIN_LENGTH,
    `a public reason is at least ${PUBLIC_MODERATION_REASON_MIN_LENGTH} characters`,
  )
  .max(
    PUBLIC_MODERATION_REASON_MAX_LENGTH,
    `a public reason is at most ${PUBLIC_MODERATION_REASON_MAX_LENGTH} characters`,
  )
  .pipe(
    humanTextSchema({
      min: PUBLIC_MODERATION_REASON_MIN_LENGTH,
      max: PUBLIC_MODERATION_REASON_MAX_LENGTH,
    }),
  );

/**
 * A server function's validator for a request that carries a moderator's
 * reason.
 *
 * A reason the schema turns down is the moderator's to fix, so it goes back
 * as a refusal in the schema's words, which the console reads. Anything else
 * wrong with the request is the page's own slip and stays the server's
 * error, kept off the page.
 */
export function refusingReasons<S extends z.ZodType>(schema: S) {
  return (input: z.input<S>): z.output<S> => {
    const parsed = schema.safeParse(input);
    if (parsed.success) return parsed.data;
    const reasons = parsed.error.issues.filter((issue) =>
      issue.path.some((key) => typeof key === "string" && /reason/i.test(key)),
    );
    if (reasons.length > 0) {
      throw new UserFacingError(reasons.map((issue) => issue.message).join("; "));
    }
    throw parsed.error;
  };
}

/** One row of the log, as a screen reads it. */
export interface ModerationLogEntry {
  id: string;
  actorUserId: string;
  actorName: string;
  action: ModerationAction;
  subjectType: ModerationSubject;
  subjectId: string;
  reason: string;
  details: ModerationDetails | null;
  createdAt: string;
  /**
   * What the subject is called now: the player's name, or the map's or the
   * match's. Null when the subject is gone, and the screen shows its id.
   */
  subjectName: string | null;
  /** For an unban or a map put back, the ban or the hide it undid. */
  reverses: ModerationReversedAct | null;
}

/** The earlier act a reversal undoes: the latest of its kind on the subject. */
export interface ModerationReversedAct {
  id: string;
  actorName: string;
  createdAt: string;
}

/** How much of the log one page holds. */
export const MODERATION_LOG_PAGE_SIZE = 50;

/** Where the next page of the log starts: just past the last row read. */
export const moderationLogCursorSchema = z.object({
  createdAt: z.iso.datetime(),
  id: moderationIdSchema,
});

export type ModerationLogCursor = z.infer<typeof moderationLogCursorSchema>;

export const moderationLogRequestSchema = z.object({
  subjectType: moderationSubjectSchema.optional(),
  subjectId: z.string().min(1).max(64).optional(),
  actorUserId: z.string().min(1).max(64).optional(),
  limit: z.number().int().positive().max(MODERATION_LOG_PAGE_SIZE).optional(),
  /** Read only rows older than this one. */
  before: moderationLogCursorSchema.optional(),
});

export type ModerationLogRequest = z.infer<typeof moderationLogRequestSchema>;

/** One page of the log, and whether older rows remain. */
export interface ModerationLogPage {
  actions: ModerationLogEntry[];
  hasOlder: boolean;
}

/** The longest text the player lookup reads. A user id is far shorter. */
export const MODERATION_PLAYER_QUERY_MAX_LENGTH = 80;

/**
 * The longest a lookup may be as typed or pasted. A link to a profile, map or
 * match can run past the search's own limit, so it is read whole and only
 * text that is searched is cut to that limit.
 */
export const MODERATION_LOOKUP_MAX_LENGTH = 2048;

/** How many players one lookup returns. */
export const MODERATION_PLAYER_LOOKUP_LIMIT = 20;

/** How many of a player's maps and lobbies the console lists. */
export const MODERATION_PLAYER_CONTENT_LIMIT = 50;

export const moderationPlayerLookupSchema = z.object({
  query: z.string().trim().min(1).max(MODERATION_PLAYER_QUERY_MAX_LENGTH),
});

export const moderationPlayerRequestSchema = z.object({
  userId: z.string().min(1).max(MODERATION_PLAYER_QUERY_MAX_LENGTH),
});

/**
 * A player as the moderation console shows them.
 *
 * No email: staff act on what a player did here, and the address is not
 * part of that. `banned` is whether a ban is in force now; a ban that ran out
 * keeps its reason and expiry, and reads as not banned.
 */
export interface ModerationPlayer {
  id: string;
  name: string;
  role: string;
  banned: boolean;
  banReason: string | null;
  banExpires: string | null;
  joinedAt: string;
}

/** A map a player wrote, listed or not. */
export interface ModerationPlayerMap {
  mapId: string;
  name: string;
  hiddenAt: string | null;
}

/** A lobby a player opened that is still open. */
export interface ModerationPlayerLobby {
  matchId: string;
  name: string;
  isPrivate: boolean;
  createdAt: string;
}

export interface ModerationPlayerDetail {
  player: ModerationPlayer;
  maps: ModerationPlayerMap[];
  lobbies: ModerationPlayerLobby[];
}

/** How many rows of a player's record the console reads. */
export const MODERATION_RECORD_LIMIT = 50;

/** A match id, as the match players read takes it. */
export const moderationMatchRequestSchema = z.object({
  matchId: z.string().min(1).max(MODERATION_PLAYER_QUERY_MAX_LENGTH),
});

/** A match, and the people who hold its seats, for a moderator. */
export interface ModerationMatchPlayers {
  matchId: string;
  name: string;
  phase: string;
  startedAt: string | null;
  completedAt: string | null;
  players: ModerationPlayer[];
}
