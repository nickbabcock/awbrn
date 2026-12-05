import type { AwbrnMapDocument } from "#/maps/map_document.ts";
import type {
  CombatEventMessage,
  GameCommand as WasmGameCommand,
  MatchReviewBoundary,
  MatchReviewOutline,
  MatchReviewState,
  MatchGameState as WasmMatchGameState,
  MatchResults,
  ObservedTransition,
  PlayerUpdateMessage as WasmPlayerUpdateMessage,
  PublicPlayerState as WasmPublicPlayerState,
  SpectatorMessage,
  TurnChangeMessage,
  UnitMovedMessage,
  WasmActionResponse as GeneratedWasmActionResponse,
  WireVisibleTerrain,
  WireVisibleUnit,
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
export type VisibleUnit = WireVisibleUnit;
export type VisibleTerrain = WireVisibleTerrain;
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

export interface ReviewStateMessage extends MatchReviewState {
  type: "reviewState";
}

/**
 * The refusal of a question about the past that this match will not answer:
 * one with no log to read, or one somebody watching a fogged match asks.
 */
export const REVIEW_REFUSED = "this match cannot be reviewed";

/**
 * The board a review answer shows its viewer, or null where they may see
 * none: somebody watching a fogged match. The host sends that as null; an
 * engine leaves an empty field out, so an answer without one says the same.
 */
export function reviewedObservation(
  message: Pick<ReviewStateMessage, "observation">,
): ReviewStateMessage["observation"] {
  return message.observation ?? null;
}

/**
 * What a seat's log says of a run of actions. `slotIndex` is the seat the
 * host answered for, so a page that has since been handed another seat drops
 * it; null, with no lines, for somebody holding no seat.
 */
export interface ReviewSummariesMessage extends SeatSummaryAnswer {
  type: "reviewSummaries";
  slotIndex: number | null;
  /**
   * The host could not say the run. Its lines go on saying who acted, and
   * the page does not ask about them again.
   */
  failed: boolean;
}

/**
 * A question about the past that was not answered: the outline, or a moment
 * of the match. It names the question, so the page never reads it as its own
 * order refused, as it reads an `error`. `message` is {@link REVIEW_REFUSED}
 * where the match will not answer the question, and says what failed where it
 * could not.
 */
export interface ReviewFailedMessage {
  type: "reviewFailed";
  request: ReviewOutlineRequest["type"] | ReviewSeekRequest["type"];
  message: string;
}

/**
 * An answer about a run of a log that says nothing of it: no run at all.
 * `failed` where the host could not say the run, and not where it may tell
 * the viewer nothing, as it tells somebody watching a fogged match.
 */
export function emptySummaries(slotIndex: number | null, failed: boolean): ReviewSummariesMessage {
  return { type: "reviewSummaries", slotIndex, first: 0, last: -1, lines: [], failed };
}

/**
 * The answer to a question about the past that cannot be answered, typed as
 * the question asked: a run of the log comes back as a run that failed, and
 * anything else as a {@link ReviewFailedMessage}.
 */
export function reviewRefusal(
  question: ReviewRequest["type"],
  slotIndex: number | null,
  message: string,
): ReviewFailedMessage | ReviewSummariesMessage {
  return question === "reviewSummaries"
    ? emptySummaries(slotIndex, true)
    : { type: "reviewFailed", request: question, message };
}

const REVIEW_TYPES: ReadonlySet<string> = new Set<ReviewRequest["type"]>([
  "reviewOutline",
  "reviewSeek",
  "reviewSummaries",
]);

/**
 * Whether a websocket message from a viewer is meant as a question about the
 * past, well formed or not: one that is not is refused as such, and never read
 * as an order.
 */
export function isReviewMessage(message: unknown): message is { type: ReviewRequest["type"] } {
  return (
    typeof message === "object" &&
    message !== null &&
    "type" in message &&
    typeof message.type === "string" &&
    REVIEW_TYPES.has(message.type)
  );
}

/** Whether a websocket message from a viewer is a question about the past. */
export function asReviewRequest(message: unknown): ReviewRequest | null {
  if (typeof message !== "object" || message === null || !("type" in message)) {
    return null;
  }
  if (message.type === "reviewOutline") {
    return { type: "reviewOutline" };
  }
  if (message.type === "reviewSummaries" && "first" in message && "last" in message) {
    const { first, last } = message;
    if (
      typeof first === "number" &&
      typeof last === "number" &&
      Number.isInteger(first) &&
      Number.isInteger(last) &&
      first >= 0 &&
      last >= first
    ) {
      return { type: "reviewSummaries", first, last };
    }
    return null;
  }
  if (message.type === "reviewSeek" && "index" in message) {
    if (message.index === null) {
      return { type: "reviewSeek", index: null };
    }
    if (
      typeof message.index === "number" &&
      Number.isInteger(message.index) &&
      message.index >= 0
    ) {
      return { type: "reviewSeek", index: message.index };
    }
  }
  return null;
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
 * wants out resigns. The match durable object rejects one on the player
 * websocket as well, because a websocket carries whatever the far end writes.
 *
 * Every command but `resign` is an order the seat holding the turn gives. A
 * seat may resign on anybody's turn, which is why it is the one command the
 * page offers a player who is not on the move.
 */
export type PlayerCommand = Exclude<MatchCommand, { type: "timeout" }>;
export type ActivatePowerCommand = Extract<PlayerCommand, { type: "activatePower" }>;
export type EndTurnCommand = Extract<PlayerCommand, { type: "endTurn" }>;
export type ResignCommand = Extract<PlayerCommand, { type: "resign" }>;

export type UnitMoved = UnitMovedMessage;
export type TurnChange = TurnChangeMessage;
export type CombatEvent = CombatEventMessage;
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
