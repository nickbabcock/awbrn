import { z } from "zod";
import { coRoster, isKnownCoId } from "#/co_roster.ts";
import { awbrnMapDocumentSchema } from "#/maps/map_document.ts";
import { MAP_ID_LENGTH } from "#/maps/map_id.ts";
import { mapRefSchema } from "#/maps/schemas.ts";
import { moderationReasonSchema, publicModerationReasonSchema } from "#/moderation/schemas.ts";
import { factions } from "#/factions.ts";
import { pageCursorSchema } from "#/utils/cursor.ts";
import { humanTextSchema } from "#/utils/human_text.ts";
import { matchIdSchema } from "./match_id.ts";
import type { UnitKind } from "#/wasm/awbrn_wasm.js";
import { MAX_SIDES } from "./teams.ts";
import { isUnitKind, unitList } from "./unit_rules.ts";

/** The longest match name, the same as the longest map name it often borrows. */
export const MATCH_NAME_MAX = 80;

/**
 * The most starting funds a host may give each army.
 *
 * The engine holds funds as a u32, and AWBW's own options stop well short of
 * this, so the ceiling is a game setting rather than a storage limit.
 */
export const MAX_STARTING_FUNDS = 1_000_000;

/**
 * The most seats a match can have: every seat fields its own army, so there
 * are never more seats than armies.
 */
export const MAX_MATCH_SEATS = factions.length;

/** The longest list of ids a request may name, before duplicates are dropped. */
const MAX_ID_LIST = 64;

/**
 * A CO or army id. Both are small catalog numbers (the engine reads them as a
 * byte); the catalogs themselves are checked where the id is used.
 */
const catalogIdSchema = z.number().int().positive().max(255);

const slotIndexSchema = z
  .number()
  .int()
  .nonnegative()
  .max(MAX_MATCH_SEATS - 1);

/** A private lobby's join link token. */
export const joinSlugSchema = z.string().max(64);

/**
 * A match page's request. A join link too long to be one grants nothing, the
 * same as a wrong one, rather than taking the page down.
 */
export const matchViewRequestSchema = z.object({
  matchId: matchIdSchema,
  joinSlug: joinSlugSchema.nullish().catch(null),
});

/**
 * The COs no seat in the match may take (All).
 *
 * The host sets the list once, when the lobby is opened, and it does not
 * change after that: a ban that could arrive after a player picked would take
 * a CO out from under them. Seats may add their own bans on top of it. Ids are written once each and in ascending order,
 * so two hosts who ban the same COs store the same setting.
 *
 * A ban list that names every CO would leave a lobby nobody can ready in, so
 * one CO always survives it.
 */
export const bannedCoIdsSchema = z
  // Settings are read back with this schema too, so an id this build does
  // not know is dropped below rather than refused; only the list is bounded.
  .array(z.number().int().positive())
  .max(MAX_ID_LIST)
  .transform((ids) => [...new Set(ids)].filter(isKnownCoId).sort((left, right) => left - right))
  .refine(
    (ids) => ids.length < coRoster.length,
    "at least one CO has to be left for the players to choose",
  );

const unitKindSchema = z.custom<UnitKind>(isUnitKind, "unknown unit kind");

/** Unit kinds, written once each and in catalog order. */
const unitKindsSchema = z.array(unitKindSchema).max(MAX_ID_LIST).transform(unitList);

const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;

/** The longest bank or increment a host may set. */
export const MAX_CLOCK_MS = 30 * DAY_MS;

/**
 * The clock every new match runs on, in milliseconds.
 *
 * Each seat holds a bank that counts down only while its own turn is open.
 * Ending a turn adds `incrementMs` to what is left, up to `maxBankMs`. A seat
 * whose bank reaches zero is removed from the match, which is what stops a
 * match from running forever.
 */
export const matchClockSchema = z
  .object({
    initialMs: z.number().int().min(MINUTE_MS).max(MAX_CLOCK_MS),
    incrementMs: z.number().int().nonnegative().max(MAX_CLOCK_MS),
    maxBankMs: z.number().int().min(MINUTE_MS).max(MAX_CLOCK_MS),
  })
  .refine(
    (clock) => clock.maxBankMs >= clock.initialMs,
    "the bank ceiling cannot be below the starting time",
  );

/** What a host gets when they do not touch the clock: 7 days, +2 a turn. */
export const defaultMatchClock: MatchClock = {
  initialMs: 7 * DAY_MS,
  incrementMs: 2 * DAY_MS,
  maxBankMs: 7 * DAY_MS,
};

/**
 * The opponents a match may seat, easiest first.
 *
 * These are the engine's own profile identifiers and not difficulty words. A
 * retuned tier mints the next version rather than changing what an old record
 * means, so a finished match always says which opponent it was against.
 * `ai_profiles.test.ts` holds this list to the engine roster.
 */
export const aiProfileIds = ["ai-easy-v2", "ai-medium-v2", "ai-hard-v5"] as const;

export const aiProfileIdSchema = z.enum(aiProfileIds);

export type AiProfileId = (typeof aiProfileIds)[number];

/**
 * Who holds a seat.
 *
 * A seat is held by an occupant, and a person is one kind of occupant. Saying
 * it this way is what keeps a rating, a ban and a moderation record about
 * people: a query that means "a person" names `userId` and an opponent has
 * none, rather than every such query having to remember to exclude one.
 */
export const seatOccupantSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("human"), userId: z.string().min(1) }),
  z.object({ kind: z.literal("ai"), profileId: aiProfileIdSchema }),
]);

export type SeatOccupant = z.infer<typeof seatOccupantSchema>;

export const matchSettingsSchema = z
  .object({
    fogEnabled: z.boolean(),
    startingFunds: z.number().int().nonnegative(),
    hotseatEnabled: z.boolean().default(false),
    // Matches created before COs could be banned have no list, and read as a
    // match where nothing is banned.
    bannedCoIds: bannedCoIdsSchema.default([]),
    // Each seat's own bans on top of All, by slot index. Absent while no seat
    // adds any. `co_bans.ts` keeps them sorted and apart from All.
    seatBannedCoIds: z
      .array(z.array(z.number().int().positive()).max(MAX_ID_LIST))
      .max(MAX_MATCH_SEATS)
      .optional(),
    // Each seat's side, by slot index (1 is A). Absent in a free-for-all.
    teams: z.array(z.number().int().min(1).max(MAX_SIDES)).max(MAX_MATCH_SEATS).optional(),
    // Unit kinds nobody may build, and those a player builds only while they
    // own a Lab. Both are fixed once the lobby opens; absent is empty.
    unitBans: unitKindsSchema.optional(),
    labUnits: unitKindsSchema.optional(),
    // Every match runs on a clock, so the settings always name one.
    clock: matchClockSchema,
  })
  .refine(
    (settings) => !settings.labUnits?.some((kind) => settings.unitBans?.includes(kind)),
    "a unit kind cannot be both banned and a Lab unit",
  );

/**
 * A seat the host fills as the match is made.
 *
 * Only an opponent can be seated here. A person claims a seat themselves, in
 * the lobby, which is the one place a seat learns whose it is.
 */
export const matchCreateSeatSchema = z.object({
  slotIndex: slotIndexSchema,
  profileId: aiProfileIdSchema,
  /** The seat's army, when the host's own choice moved it off the map's. */
  factionId: catalogIdSchema.optional(),
});

export const matchNameSchema = humanTextSchema({ max: MATCH_NAME_MAX });

export const matchCreateRequestSchema = z
  .object({
    name: matchNameSchema,
    map: mapRefSchema,
    isPrivate: z.boolean(),
    // Stored settings are read with `matchSettingsSchema` as they are; the
    // ceiling on funds is a rule for new matches.
    settings: matchSettingsSchema.refine(
      (settings) => settings.startingFunds <= MAX_STARTING_FUNDS,
      {
        message: `starting funds are at most ${MAX_STARTING_FUNDS.toLocaleString("en-US")}`,
        path: ["startingFunds"],
      },
    ),
    /** Seats the server plays. Absent means a lobby of people. */
    aiSeats: z.array(matchCreateSeatSchema).max(MAX_MATCH_SEATS).default([]),
  })
  .refine(
    (input) => new Set(input.aiSeats.map((seat) => seat.slotIndex)).size === input.aiSeats.length,
    "a seat can only be filled once",
  )
  .refine((input) => {
    const armies = input.aiSeats.flatMap((seat) =>
      seat.factionId === undefined ? [] : [seat.factionId],
    );
    return new Set(armies).size === armies.length;
  }, "two seats cannot share an army");

export const matchBrowseRequestSchema = z.object({
  cursor: pageCursorSchema.optional(),
});

export const matchHistoryRequestSchema = z.object({
  cursor: pageCursorSchema.optional(),
});

export const matchMutationRequestSchema = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("join"),
    slotIndex: slotIndexSchema,
    factionId: catalogIdSchema,
    joinSlug: joinSlugSchema.nullable().optional(),
  }),
  z.object({ action: z.literal("leave"), slotIndex: slotIndexSchema }),
  // Host only, in the lobby: move a seat to another side.
  z.object({
    action: z.literal("setTeam"),
    slotIndex: slotIndexSchema,
    team: z.number().int().min(1).max(MAX_SIDES),
  }),
  // Host only, in the lobby: an open or CPU seat's own bans.
  z.object({
    action: z.literal("setSeatBans"),
    slotIndex: slotIndexSchema,
    coIds: z.array(catalogIdSchema).max(MAX_ID_LIST),
  }),
  z.object({
    action: z.literal("updateParticipant"),
    slotIndex: slotIndexSchema,
    factionId: catalogIdSchema.optional(),
    coId: catalogIdSchema.nullable().optional(),
    ready: z.boolean().optional(),
    joinSlug: joinSlugSchema.nullable().optional(),
  }),
]);

export const rankedConfirmationRequestSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("selectCommander"), coId: catalogIdSchema }),
  z.object({ action: z.literal("ready") }),
  z.object({ action: z.literal("refuse") }),
]);

export type MatchPhase =
  | "draft"
  | "lobby"
  | "pending"
  | "starting"
  | "active"
  | "completed"
  | "cancelled";

/** Engine reasons for a seat elimination or match ending. */
export const seatResultReasons = [
  "rout",
  "hq-capture",
  "lab-capture",
  "capture-limit",
  "day-limit",
  "resignation",
  "timeout",
  "agreement",
] as const;

export const seatResultReasonSchema = z.enum(seatResultReasons);

/** Result for one seat. Team members share the team outcome. */
export const matchOutcomes = ["win", "loss", "draw"] as const;

export const matchOutcomeSchema = z.enum(matchOutcomes);

/** Terminal seat status derived from its result reason. */
export const matchSeatStatuses = ["active", "resigned", "timed-out", "eliminated"] as const;

export const matchSeatStatusSchema = z.enum(matchSeatStatuses);

/** Ranked pools, one per `{ fog, pace }` pair. Live pools open after async ones. */
export const rankedPools = ["async", "fog_async", "live", "fog_live"] as const;

export const rankedPoolSchema = z.enum(rankedPools);

/** The recorded outcome of a ranked confirmation window. */
export const pairingStatuses = ["pending", "confirmed", "expired", "refused"] as const;

export const pairingStatusSchema = z.enum(pairingStatuses);

export type SeatResultReason = (typeof seatResultReasons)[number];
export type MatchOutcome = (typeof matchOutcomes)[number];
export type MatchSeatStatus = (typeof matchSeatStatuses)[number];
export type RankedPool = (typeof rankedPools)[number];
export type PairingStatus = (typeof pairingStatuses)[number];
export type MatchClock = z.infer<typeof matchClockSchema>;
export type MatchSettings = z.infer<typeof matchSettingsSchema>;
export type MatchCreateRequest = z.infer<typeof matchCreateRequestSchema>;
export type MatchBrowseRequest = z.infer<typeof matchBrowseRequestSchema>;
export type MatchHistoryRequest = z.infer<typeof matchHistoryRequestSchema>;
export type MatchMutationRequest = z.infer<typeof matchMutationRequestSchema>;
export type RankedConfirmationRequest = z.infer<typeof rankedConfirmationRequestSchema>;

export interface MatchCreateResponse {
  matchId: string;
  joinSlug: string | null;
}

/**
 * A taken seat in an open lobby. No commander: a lobby seals every pick
 * until the match starts, so the list has none to tell.
 */
export interface MatchBrowseSeat {
  slotIndex: number;
  factionId: number;
  /** Null when the server plays this seat. */
  userId: string | null;
  /** The person's name, or the CPU's label. */
  userName: string;
  /** The lobby's creator holds this seat. */
  isHost: boolean;
}

export interface MatchBrowseSummary {
  matchId: string;
  name: string;
  creatorName: string;
  mapId: string;
  mapRevision: number;
  maxPlayers: number;
  participantCount: number;
  openSlotCount: number;
  /** The taken seats, in slot order. */
  seats: MatchBrowseSeat[];
  settings: MatchSettings;
  createdAt: string;
}

export interface MatchBrowseResponse {
  matches: MatchBrowseSummary[];
  pageSize: number;
  hasNextPage: boolean;
  nextCursor: string | null;
}

export interface MyMatchParticipantSummary {
  slotIndex: number;
  factionId: number;
  coId: number | null;
  ready: boolean;
  joinedAt: string;
  updatedAt: string;
}

export interface MyMatchSummary {
  matchId: string;
  name: string;
  phase: MatchPhase;
  creatorName: string;
  mapId: string;
  mapRevision: number;
  maxPlayers: number;
  participantCount: number;
  openSlotCount: number;
  isPrivate: boolean;
  settings: MatchSettings;
  createdAt: string;
  updatedAt: string;
  startedAt: string | null;
  /** The seat on the move, or null while no turn is open. */
  activeSlotIndex: number | null;
  /** When the active seat runs out, or null with no open turn. */
  turnDeadlineAt: string | null;
  viewerParticipants: MyMatchParticipantSummary[];
}

export interface MyMatchesResponse {
  /** The viewer's ongoing matches. */
  matches: MyMatchSummary[];
  /** The viewer has held a seat in any match, finished ones included. */
  hasPlayed: boolean;
}

/** How many of the viewer's matches are waiting on them to act. */
export interface MatchesAwaitingResponse {
  awaiting: number;
}

export interface MatchParticipantSnapshot {
  /** Null when the server plays this seat. */
  userId: string | null;
  aiProfileId: AiProfileId | null;
  /** The person's name, or the opponent's label. Always something to show. */
  userName: string;
  slotIndex: number;
  factionId: number;
  coId: number | null;
  /**
   * The seat has chosen a commander that this viewer may not see yet. The
   * commander is withheld until the match starts, so `coId` is null.
   */
  isCoSealed?: boolean;
  ready: boolean;
  joinedAt: string;
  updatedAt: string;
}

export interface MatchSnapshot {
  matchId: string;
  name: string;
  phase: MatchPhase;
  creatorUserId: string;
  creatorName: string;
  mapId: string;
  mapRevision: number;
  maxPlayers: number;
  isPrivate: boolean;
  joinSlug: string | null;
  settings: MatchSettings;
  createdAt: string;
  updatedAt: string;
  startedAt: string | null;
  completedAt: string | null;
  participants: MatchParticipantSnapshot[];
  /**
   * When the ranked confirmation window closes. Set only while the match is
   * pending, because no other phase has one.
   */
  confirmationDeadlineAt: string | null;
  /** The ranked pool the match is played in, or null when it is not ranked. */
  pool: RankedPool | null;
  /**
   * Set when the match does not count, with the reason the players are told.
   * Who voided it and why they did is in the moderation log, not here.
   */
  void: MatchVoidSnapshot | null;
}

export interface MatchVoidSnapshot {
  publicReason: string;
  voidedAt: string;
}

/** Void a match: one reason for the players, one for the record. */
export const matchVoidRequestSchema = z.object({
  matchId: matchIdSchema,
  publicReason: publicModerationReasonSchema,
  reason: moderationReasonSchema,
});

export type MatchVoidRequest = z.infer<typeof matchVoidRequestSchema>;

/** Close an open lobby. The players are told only that it was closed. */
export const matchCloseRequestSchema = z.object({
  matchId: matchIdSchema,
  reason: moderationReasonSchema,
});

export type MatchCloseRequest = z.infer<typeof matchCloseRequestSchema>;

export interface MatchMutationResponse {
  match: MatchSnapshot;
}

export const matchSetupPlayerSchema = z.object({
  /**
   * The person holding this seat, or null when the server plays it.
   *
   * The engine reads `aiProfileId` to decide which seats it owes turns to, so
   * these two are how a match knows the difference rather than a flag beside
   * them that could disagree.
   */
  userId: z.string().nullable().default(null),
  aiProfileId: aiProfileIdSchema.nullable().default(null),
  factionId: z.number().int(),
  /** The seat's side (1 is A), or null in a free-for-all. */
  team: z.number().int().min(1).max(MAX_SIDES).nullable(),
  startingFunds: z.number().int().nonnegative(),
  coId: z.number().int(),
});

/** How a match's secret seed is stored: 64 lowercase hexadecimal digits. */
export const MATCH_RNG_SEED_PATTERN = /^[0-9a-f]{64}$/;

export const matchSetupSchema = z.object({
  matchId: matchIdSchema,
  mapId: z.string().length(MAP_ID_LENGTH),
  revision: z.number().int().positive(),
  map: awbrnMapDocumentSchema,
  players: z.array(matchSetupPlayerSchema),
  fogEnabled: z.boolean(),
  startingFunds: z.number().int().nonnegative(),
  unitBans: z.array(unitKindSchema).default([]),
  labUnits: z.array(unitKindSchema).default([]),
  creatorUserId: z.string(),
  pool: rankedPoolSchema.nullable().default(null),
  season: z.number().int().positive().nullable().default(null),
  clock: matchClockSchema,
  /**
   * The match's secret, which every roll of its luck comes from: 32 bytes the
   * match host makes as it starts the match (see `match_seed.ts`). It stays
   * with the match's own log. Nothing sends it to a seat or a watcher, and
   * the replay archive is written without it. Absent only from a match
   * started before matches had one, which is given one when it is next read.
   */
  rngSeed: z.string().regex(MATCH_RNG_SEED_PATTERN).optional(),
});

export type MatchSetupPlayer = z.infer<typeof matchSetupPlayerSchema>;
export type MatchSetup = z.input<typeof matchSetupSchema>;

/** One seat in a finished match, with the result recorded for it. */
export interface MatchHistorySeat {
  slotIndex: number;
  /** Null when the server played this seat. */
  userId: string | null;
  aiProfileId: AiProfileId | null;
  userName: string;
  factionId: number;
  coId: number | null;
  /** Null while a completed match has no recorded result for the seat. */
  outcome: MatchOutcome | null;
  placement: number | null;
  reason: SeatResultReason | null;
  /**
   * What the match did to this seat's rating.
   *
   * Null on an unranked match, and null on a ranked one until the pool's
   * rating writer reaches the result. The report tells those two apart with
   * the entry's `pool`.
   */
  ratingBefore: number | null;
  ratingAfter: number | null;
}

/** One finished match, as an after action report about one of its players. */
export interface MatchHistoryEntry {
  matchId: string;
  name: string;
  mapId: string;
  mapRevision: number;
  mapName: string;
  awbwMapId: number | null;
  isPrivate: boolean;
  settings: MatchSettings;
  startedAt: string | null;
  completedAt: string;
  /** Every seat the reported player held. More than one means a hotseat match. */
  playerSlotIndexes: number[];
  /** The ranked pool this match was played in, or null when it was not ranked. */
  pool: RankedPool | null;
  seats: MatchHistorySeat[];
  /** False when the archive is missing, so the page never offers a dead file. */
  hasReplay: boolean;
}

export interface MatchHistoryResponse {
  matches: MatchHistoryEntry[];
  pageSize: number;
  hasNextPage: boolean;
  nextCursor: string | null;
}
