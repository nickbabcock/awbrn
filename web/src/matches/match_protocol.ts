import { z } from "zod";
import type { AwbrnMapDocument } from "#/maps/map_document.ts";
import type {
  GameCommand as WasmGameCommand,
  MatchReviewArrival,
  MatchReviewBoundary,
  MatchReviewOutline,
  MatchReviewState,
  MatchGameState as WasmMatchGameState,
  MatchResults,
  Observation,
  ObservedTransition,
  PlayerUpdateMessage as WasmPlayerUpdateMessage,
  PublicPlayerState as WasmPublicPlayerState,
  SpectatorMessage,
  WasmActionResponse as GeneratedWasmActionResponse,
} from "#/wasm/awbrn_server.js";
import type { MatchClockState } from "./match_clock.ts";
import type { MatchSetup } from "./schemas.ts";
import type { SeatSummaryAnswer } from "./seat_summaries.ts";

export interface MatchError {
  code: string;
  message: string;
  httpStatus: number;
  details?: unknown;
}

export interface MatchSuccess<T> {
  ok: true;
  value: T;
}

export interface MatchFailure {
  ok: false;
  error: MatchError;
}

export type MatchResult<T> = MatchSuccess<T> | MatchFailure;

export type PublicPlayerState = WasmPublicPlayerState;
export type MatchGameState = WasmMatchGameState;
export type LiveTransition = ObservedTransition;
/** What the engine decided for every seat, once a match is over. */
export type { MatchResults, SeatResult } from "#/wasm/awbrn_server.js";

export interface InitialBoardMessage {
  type: "initialBoard";
  mapId: string;
  revision: number;
  map: AwbrnMapDocument;
  gameState: MatchGameState | null;
}

export interface ConnectedMessage {
  type: "connected";
  slotIndex: number | null;
}

export interface AckMessage {
  type: "ack";
}

/**
 * A viewer asking for every boundary the match can be read at.
 *
 * The answer carries no board, so it is asked for once and holds for the rest
 * of the match: what arrives after it are the actions the viewer watches
 * happen.
 */
export interface ReviewOutlineRequest {
  type: "reviewOutline";
}

/** A viewer asking to be shown one boundary of the match. */
export interface ReviewSeekRequest {
  type: "reviewSeek";
  /**
   * How many actions had been taken, so `0` opens the match, and `null` is
   * the match as it stands.
   *
   * The end of a match that is still being played is a moving target, so a
   * viewer coming back to it names it rather than counting to it: a number
   * that was the end when the viewer read it may be an action behind by the
   * time the question arrives.
   */
  index: number | null;
  /**
   * Which of the page's seeks this is: a number the page gives each seek it
   * sends, growing for as long as the page is open. The answer, or the
   * refusal, says it back, so the page reads an answer as the seek it
   * belongs to and passes over one to a seek it has stopped waiting on. It
   * is opaque to the host, and said back only to the socket that asked.
   */
  seek: number;
}

/**
 * A seat asking what the actions reaching boundaries `first` to `last` were,
 * as its log says them: the lines a page that was open would have said.
 *
 * It names no seat. The host answers for the seat the connection was given
 * when it signed in, and answers somebody holding no seat with nothing.
 */
export interface ReviewSummariesRequest {
  type: "reviewSummaries";
  first: number;
  last: number;
}

/**
 * What a viewer may ask about a match's past.
 *
 * None of these is an order, so all are open to somebody watching as well
 * as to somebody playing. None names an action either: a viewer asks for a
 * moment and is answered with the board they are entitled to see at it, or
 * for a run of its log and is answered with what its own seat was shown,
 * which is what keeps a fogged match's history hidden while it is still
 * being played.
 */
export type ReviewRequest = ReviewOutlineRequest | ReviewSeekRequest | ReviewSummariesRequest;

export type ReviewBoundary = MatchReviewBoundary;

export interface ReviewOutlineMessage extends MatchReviewOutline {
  type: "reviewOutline";
}

/**
 * How a seek reached the moment it answers, with the board there once: a
 * step forward as the action, whose post-state is the board, and any other
 * move as the board alone.
 */
export type ReviewArrival = MatchReviewArrival;

/** The board a seek arrived at, wherever the arrival carries it. */
export function arrivalBoard(arrival: ReviewArrival): Observation {
  switch (arrival.kind) {
    case "step":
      return arrival.transition.post;
    case "jump":
      return arrival.observation;
    default:
      return arrival satisfies never;
  }
}

export interface ReviewStateMessage extends MatchReviewState {
  type: "reviewState";
  /** The seek this answers ({@link ReviewSeekRequest.seek}). */
  seek: number;
}

/**
 * Why a question about the past went unanswered: `refused` where the match
 * will not answer it, as one with no log to read, or a watcher's question
 * about a match that shows them nothing; `failed` where it could not.
 */
export type ReviewFailureReason = "refused" | "failed";

/**
 * A question about the past that was not answered: the outline, or a moment
 * of the match. It names the question, so the page never reads it as its own
 * order refused, as it reads an `error`.
 */
export interface ReviewFailedMessage {
  type: "reviewFailed";
  request: ReviewOutlineRequest["type"] | ReviewSeekRequest["type"];
  reason: ReviewFailureReason;
  /**
   * The code of what failed, for a log. Never the engine's message, which
   * reads the authority's whole position, fog and all.
   */
  detail?: string;
  /**
   * The seek this refuses ({@link ReviewSeekRequest.seek}), where the
   * question was a seek that said which. The outline is asked once at a
   * time, and says none.
   */
  seek?: number;
}

/**
 * What a seat's log says of a run of actions. `slotIndex` is the seat the
 * host answered for, so a page that has since been handed another seat drops
 * it. The run is `said`, with its lines; `withheld` where the match will not
 * say it, as to somebody watching a match that shows them nothing, or from a
 * match with no log to read; or `failed`, where the host could not say it.
 * Lines that are not said go on saying who acted, and the page does not ask
 * about them again.
 */
export type ReviewSummariesMessage = { type: "reviewSummaries"; slotIndex: number | null } & (
  | ({ outcome: "said" } & SeatSummaryAnswer)
  | { outcome: "withheld" }
  | { outcome: "failed" }
);

/**
 * The answer to a question about the past that goes unanswered, typed as
 * the question asked: a run of the log comes back withheld where it was
 * refused and failed where it failed, and anything else as a
 * {@link ReviewFailedMessage}.
 */
export function reviewRefusal(
  question: ReviewQuestion,
  slotIndex: number | null,
  reason: ReviewFailureReason,
  detail?: string,
): ReviewFailedMessage | ReviewSummariesMessage {
  if (question.type === "reviewSummaries") {
    return {
      type: "reviewSummaries",
      slotIndex,
      outcome: reason === "refused" ? "withheld" : "failed",
    };
  }
  return {
    type: "reviewFailed",
    request: question.type,
    reason,
    ...(detail === undefined ? {} : { detail }),
    ...(question.seek === undefined ? {} : { seek: question.seek }),
  };
}

/** A question about the past as it is answered: its type, and the seek it was, if one. */
export interface ReviewQuestion {
  type: ReviewRequest["type"];
  seek?: number;
}

/** The answer to a seek, which says back which seek it answers. */
export function reviewAnswer(state: MatchReviewState, seek: number): ReviewStateMessage {
  return { type: "reviewState", ...state, seek };
}

const reviewTypeSchema = z.enum(["reviewOutline", "reviewSeek", "reviewSummaries"]);

/** A count of actions taken, which reaches the engine as an index into the log. */
const actionCount = z.number().int().nonnegative();

/** The page's number for one of its seeks, which the host only says back. */
const seekId = z.number().int().nonnegative();

const reviewRequestSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("reviewOutline") }),
  z.object({ type: z.literal("reviewSeek"), index: actionCount.nullable(), seek: seekId }),
  z
    .object({ type: z.literal("reviewSummaries"), first: actionCount, last: actionCount })
    .refine(({ first, last }) => last >= first),
]) satisfies z.ZodType<ReviewRequest>;

/**
 * A websocket message from a viewer read as a question about the past.
 *
 * Null for anything that is not one, which is read as an order. A message
 * meant as one, by its type, that is not well formed comes back with no
 * `request`: it is refused as the question it was, and never read as an
 * order. A well-formed one keeps only the fields the question has, so a seat
 * a viewer writes into it never reaches the host.
 */
export function parseReviewRequest(
  message: unknown,
): (ReviewQuestion & { request: ReviewRequest | null }) | null {
  const question = z.object({ type: reviewTypeSchema }).safeParse(message);
  if (!question.success) return null;
  const request = reviewRequestSchema.safeParse(message);
  // A seek refused as malformed still says which it was, where it said, so
  // the page is not left waiting on it.
  const seek =
    question.data.type === "reviewSeek" ? z.object({ seek: seekId }).safeParse(message) : null;
  return {
    type: question.data.type,
    ...(seek?.success ? { seek: seek.data.seek } : {}),
    request: request.success ? request.data : null,
  };
}

export interface ErrorMessage {
  type: "error";
  message: string;
}

/**
 * How much time the seats have left, in milliseconds.
 *
 * Sent when a client connects and after every action, so a client counts down
 * from the server's numbers instead of keeping a clock of its own.
 */
export interface MatchClockMessage {
  type: "clock";
  activeSlot: number;
  /** When the active seat runs out, as a unix timestamp in milliseconds. */
  deadlineAt: number;
  /** Time left for each seat, by slot index. */
  banksMs: Record<number, number>;
}

/** Every command the engine accepts, whoever submits it. */
export type MatchCommand = WasmGameCommand;

/**
 * A command a seat may send over the live-match websocket.
 *
 * The clock belongs to the host, so `timeout` is not among them: a seat that
 * wants out resigns. A websocket carries whatever the far end writes, so the
 * engine refuses one from a seat however it is spelled, and takes a seat's
 * command only as the match would write it to its log. The host times a seat
 * out through `WasmMatch.timeOut`.
 *
 * Every command but `resign` is an order the seat holding the turn gives. A
 * seat may resign on anybody's turn, which is why it is the one command the
 * page offers a player who is not on the move.
 */
export type PlayerCommand = Exclude<MatchCommand, { type: "timeout" }>;
export type ActivatePowerCommand = Extract<PlayerCommand, { type: "activatePower" }>;
export type EndTurnCommand = Extract<PlayerCommand, { type: "endTurn" }>;
export type ResignCommand = Extract<PlayerCommand, { type: "resign" }>;

export type PlayerUpdateMessage = WasmPlayerUpdateMessage;
export type SpectatorNoticeMessage = Extract<SpectatorMessage, { type: "spectatorNotice" }>;
export type SpectatorStateMessage = Extract<SpectatorMessage, { type: "spectatorState" }>;

/**
 * The match is over, with what the engine decided for every seat.
 *
 * This is announced once, at the moment the result is recorded, so a player
 * watching the board learns the match ended from the match itself rather than
 * from the absence of anything happening next. It carries no rating: a rating
 * is applied after the match, by the pool that owns it, and reaches the player
 * on their own socket.
 *
 * The results are public. Everything a fogged match was hiding is decided by
 * the time this is sent, so a spectator is told the same as a player.
 */
export interface MatchOverMessage {
  type: "matchOver";
  results: MatchResults;
}

export type MatchWebSocketMessage =
  | InitialBoardMessage
  | ConnectedMessage
  | AckMessage
  | ErrorMessage
  | PlayerUpdateMessage
  | SpectatorNoticeMessage
  | SpectatorStateMessage
  | ReviewOutlineMessage
  | ReviewStateMessage
  | ReviewSummariesMessage
  | ReviewFailedMessage
  | MatchOverMessage
  | MatchClockMessage;

export type WasmActionResponse = GeneratedWasmActionResponse;

export function matchClockMessage(clock: MatchClockState): MatchClockMessage {
  return {
    type: "clock",
    activeSlot: clock.activeSlot,
    deadlineAt: clock.deadlineAt,
    banksMs: clock.banksMs,
  };
}

export function ok<T>(value: T): MatchSuccess<T> {
  return { ok: true, value };
}

export function err(
  code: string,
  message: string,
  httpStatus: number,
  details?: unknown,
): MatchFailure {
  return {
    ok: false,
    error: {
      code,
      message,
      httpStatus,
      details,
    },
  };
}

export function normalizeCaughtError(error: unknown): MatchFailure {
  const wasmError = parseWasmMatchError(error);
  if (wasmError) {
    return {
      ok: false,
      error: wasmError,
    };
  }

  if (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    typeof error.code === "string" &&
    "message" in error &&
    typeof error.message === "string" &&
    "httpStatus" in error &&
    typeof error.httpStatus === "number"
  ) {
    return {
      ok: false,
      error: {
        code: error.code,
        message: error.message,
        httpStatus: error.httpStatus,
        details: "details" in error ? error.details : undefined,
      },
    };
  }

  return err("internalError", "unexpected match failure", 500, {
    reason: error instanceof Error ? error.message : String(error),
  });
}

/**
 * The close code of a match socket closed because the same person opened
 * too many others on the match. The page does not reconnect on its own after
 * it, or two of their tabs would take turns closing each other.
 */
export const MATCH_SOCKET_SUPERSEDED = 4008;

/** The engine crashed or could not load the match. The page stops, and offers to try again. */
export const MATCH_SOCKET_CRASHED = 4010;

/** A moderator voided the match. The page does not reconnect. */
export const MATCH_SOCKET_VOIDED = 4011;

/**
 * Why the socket closed for good, rather than to be retried:
 * - `superseded`: the same person opened too many others on the match.
 * - `stale`: the site has a new version, which this page is not.
 * - `signedOut`: the session it was opened under has ended.
 * - `failed`: the page could not take a message the match sent, and stopped
 *   rather than going on from a board it may have left half updated.
 * - `crashed`: the game engine crashed, or could not load the match.
 * - `voided`: a moderator voided the match.
 */
export type MatchSocketStop =
  | "superseded"
  | "stale"
  | "signedOut"
  | "failed"
  | "crashed"
  | "voided";

export function initialMatchConnectionMessages(
  setup: Pick<MatchSetup, "mapId" | "revision" | "map">,
  slotIndex: number | null,
  gameState: MatchGameState | null,
  spectatorNotice: SpectatorNoticeMessage | null = null,
): MatchWebSocketMessage[] {
  const messages: MatchWebSocketMessage[] = [
    {
      type: "initialBoard",
      mapId: setup.mapId,
      revision: setup.revision,
      map: setup.map,
      gameState,
    },
  ];

  if (spectatorNotice) {
    messages.push(spectatorNotice);
  }

  messages.push({
    type: "connected",
    slotIndex,
  });

  return messages;
}

const WASM_ERROR_PREFIX = "AWBRN_MATCH_ERROR:";

function parseWasmMatchError(error: unknown): MatchError | null {
  if (!(error instanceof Error) || !error.message.startsWith(WASM_ERROR_PREFIX)) {
    return null;
  }

  try {
    const parsed = JSON.parse(error.message.slice(WASM_ERROR_PREFIX.length)) as {
      code?: unknown;
      message?: unknown;
      httpStatus?: unknown;
      details?: unknown;
    };

    if (
      typeof parsed.code === "string" &&
      typeof parsed.message === "string" &&
      typeof parsed.httpStatus === "number"
    ) {
      return {
        code: parsed.code,
        message: parsed.message,
        httpStatus: parsed.httpStatus,
        details: parsed.details,
      };
    }
  } catch {
    return null;
  }

  return null;
}
