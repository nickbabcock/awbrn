import type { AwbrnMapDocument } from "#/maps/map_document.ts";
import type { ActivatablePowerLevel } from "#/replay/power_meter.ts";
import type { Observation, ObservedTransition } from "#/wasm/awbrn_server.js";
import { recordFalls, type ArmyFall } from "./components/army_falls.ts";
import {
  seenActionOutcome,
  seenLogLine,
  type SeenAction,
  type SeenOutcome,
  type Viewer,
} from "./components/transition_summary.ts";
import {
  turnLines,
  turnLogBoundaries,
  withSeenActions,
  type LogBoundary,
} from "./components/turn_log.ts";
import {
  arrivalBoard,
  type InitialBoardMessage,
  type MatchClockMessage,
  type MatchResults,
  type MatchSocketStop,
  type MatchWebSocketMessage,
  type ReviewBoundary,
  type ReviewFailedMessage,
  type ReviewStateMessage,
} from "./match_protocol.ts";
import { afterReviewFailed, REVIEW_FAILED_WORDS } from "./match_review.ts";
import type { LogLine } from "./log_line.ts";
import { MAX_SUMMARY_SPAN } from "./seat_summaries.ts";
import type { SocketStatus } from "#/sockets/socket_machine.ts";

/**
 * One match as this page holds it, as a pure state machine: what the socket
 * said, what the page asked of it, and what the viewer is reading.
 *
 * Every socket frame and every intent of the page is an event, and
 * {@link reduceSession} is the whole of what each one does to the state. What
 * an event does beyond the state (a call to the engine, a line said aloud) it
 * returns as {@link SessionEffect}s, which the interpreter (`MatchSession`, in
 * `match_session.ts`) carries out in the order the frames arrived. Nothing
 * here knows React, the store or the engine: values the page shows are
 * functions of the state (`sessionTurnLog`, `currentIndex`, ...).
 *
 * The state has three regions that move independently. The socket's
 * (`socket`) is what the connection did. The board's (`boardLoad`, and
 * `boardAsk`) is whether the engine has a board to read, and which board the
 * session asked it for last. The review's (`review`) is a union
 * on its `phase`, so a combination the page never meant, as a moment on the
 * board while the board is live, cannot be said.
 */

/** Said when a question about the past could not be put to the host at all. */
export const REVIEW_UNREACHABLE = "The match could not be read because the connection is not open.";
/** Said when the board could not be put back after a reading; a reconnect rebuilds it. */
export const REVIEW_RESTORE_FAILED = "The live board could not be restored. Reconnect to catch up.";
/** Said when somebody watching a fogged match reaches for its past. */
export const FOG_REVIEW_WORDS = "A fogged match can only be read back by the seats playing it.";

/** The orders a seat may have out that the page waits on, as a spinner. */
export interface PendingOrders {
  endTurn: boolean;
  resign: boolean;
  /** The power being activated, until the board shows it. */
  power: ActivatablePowerLevel | undefined;
}

const NO_ORDERS: PendingOrders = { endTurn: false, resign: false, power: undefined };

/** A step by actions or turns, held until the outline can say where it lands. */
export interface HeldStep {
  kind: "action" | "turn";
  delta: number;
}

/** A moment on the board, and the end of the log as the host last said. */
export interface ReviewPosition {
  index: number;
  total: number;
}

/** What a board out of play is waiting on, in every phase of a reading. */
interface OutOfPlay {
  /** True while a question the keys wait on is out. */
  isBusy: boolean;
  /**
   * True while any seek is on its way to the board: a step's, a drag's or the
   * way back's.
   */
  isSeeking: boolean;
  /**
   * A step asked for before the outline could say where it lands. Where a
   * turn begins is a fact about the whole match, so the step is taken when
   * the outline comes rather than lost under a key that did nothing.
   */
  heldStep: HeldStep | null;
  /** The turn the live match last passed to while the board was out of play. */
  turnPassed: TurnPassed | null;
}

/** A turn of the live match: whose, and the day it is on. */
export interface TurnPassed {
  slot: number;
  day: number;
}

/**
 * What the page says of a reading, each once, as it happens: the viewer's
 * turn come, a jump back to live with the turn passed to meanwhile, or a
 * landing on the newest action ({@link reviewSayingWords}).
 */
export type ReviewSaying =
  | { kind: "turnCame"; day: number }
  | { kind: "back"; turn: TurnPassed | null }
  | { kind: "landed"; index: number };

/**
 * Where a reading of the match's past stands. Its phases, in order:
 *
 * - `live`: the board is in play.
 * - `entering`: the board is out of play, and no moment has been put on it
 *   yet, so it shows what it showed when the reading began.
 * - `reading`: a moment is on the board.
 * - `returning`: the question that ends the reading is out; the board still
 *   shows the moment it was on, if any.
 */
export type ReviewState =
  | { phase: "live" }
  | ({ phase: "entering" } & OutOfPlay)
  | ({ phase: "reading"; position: ReviewPosition } & OutOfPlay)
  | ({ phase: "returning"; position: ReviewPosition | null } & OutOfPlay);

export type ReviewPhase = ReviewState["phase"];

/** A reading in any phase that holds the board out of play. */
export type ReviewOutOfPlay = Exclude<ReviewState, { phase: "live" }>;

/**
 * Whether the outline is being kept: not yet asked for on this connection,
 * asked, kept up to date by the actions that land after it, or refused.
 */
export type OutlineStatus = "unasked" | "asked" | "current" | "failed";

/**
 * The socket as the page has seen it over its life, as `matchConnection`
 * reads it: its status, whether one ever opened, whether one failed since
 * the page opened, and why the last one stopped for good, if it did.
 */
export interface SocketHistory {
  status: SocketStatus;
  hasConnected: boolean;
  isRefused: boolean;
  stopped: MatchSocketStop | null;
}

/**
 * Whether the engine has the page's board to read:
 * - `waiting`: no board has been taken yet. The keys wait for the first, as
 *   the page says it is loading: a reading has no board to name until one is
 *   asked for.
 * - `ready`: the engine took the board asked for last. A board asked for in
 *   its place, as after a reconnect, keeps it ready: steps name the board
 *   asked for last, and the engine holds them for it.
 * - `failed`: the last load failed, and nothing is drawn to read. A board
 *   that opened and failed since (`hasOpened`), as a live match whose
 *   position could not be set up on it, has failed as one that never opened.
 * - `reloading`: a board is loading in place of one that failed. The keys
 *   wait until the engine takes it, as for the first board: a step then
 *   names the new board, which the engine holds it for until it opens.
 */
export type BoardLoad =
  | { status: "waiting" }
  | { status: "ready" }
  | BoardFailure
  | { status: "reloading" };

/** A board that failed, and why, in the engine's words. */
export interface BoardFailure {
  status: "failed";
  words: string;
  /** The board opened before it failed: the match could not be set up on it. */
  hasOpened: boolean;
}

const BOARD_WAITING: BoardLoad = { status: "waiting" };

const BOARD_READY: BoardLoad = { status: "ready" };

/** A match's board: the live match, or its map only, as a fogged match's watcher is sent. */
export type BoardKind = "live" | "map";

/**
 * How a board the session asked for went, as the engine says: taken, and
 * then how it ended.
 */
export type BoardEnd =
  | { kind: "opened" }
  | { kind: "superseded" }
  | { kind: "failed"; words: string }
  | { kind: "refused"; words: string }
  /** It opened, and failed since. */
  | { kind: "broken"; words: string };

/**
 * The board the session asked the engine for last. The session asks for
 * each board itself, as the frame that sends it comes, or on Try again, and
 * hears how it went by the engine's number for it: news of a board another
 * has replaced since is passed over.
 */
export interface BoardAsk {
  /** The engine's number for it, which a reading's steps name; null before any. */
  ticket: number | null;
  kind: BoardKind | null;
  /** The kind of board on screen asked for again, as after a reconnect: its view stays. */
  isAgain: boolean;
  /** Where it stands: asked, taken by the engine, or how it ended. */
  outcome: "asked" | "taken" | BoardEnd["kind"] | null;
  /**
   * The kind of board the engine took last, which the next of its kind
   * keeps the view of. Null before one is taken, and after one fails.
   */
  shown: BoardKind | null;
  /** How many boards opened at a fresh view: each opens on the player's army. */
  openings: number;
}

const NO_BOARD_ASKED: BoardAsk = {
  ticket: null,
  kind: null,
  isAgain: false,
  outcome: null,
  shown: null,
  openings: 0,
};

/** A live board to ask for: the match as it stands after the action numbered `index`. */
export interface LiveBoard {
  observation: Observation;
  index: number;
}

export interface MatchSessionState {
  socket: SocketHistory;
  /** The seat this connection holds, null for none; undefined until it says. */
  viewerSlot: number | null | undefined;
  /** Whether a watcher was told the match is fogged, and so shown nothing. */
  spectatorFogActive: boolean | null;
  /** The board the connection opened on, and the map. */
  initialBoard: InitialBoardMessage | null;
  boardLoad: BoardLoad;
  boardAsk: BoardAsk;
  activeSlot: number | null;
  /**
   * The action that began the turn the match is on, or null before a board:
   * the board has yet to draw the turn while it stands at an earlier one.
   */
  turnBegan: number | null;
  clock: MatchClockMessage | null;
  /**
   * How the match ended, once it has. Held rather than acted on: the result
   * is read over the board that produced it.
   */
  results: MatchResults | null;
  isResultOpen: boolean;
  /** How each fallen army left, as the boards this page was handed say. */
  falls: ReadonlyMap<number, ArmyFall>;
  /**
   * One entry for each boundary, opening included, once the host has said.
   * It is asked for once on each connection, and then grows by the boundary
   * each action carries.
   */
  outline: ReviewBoundary[] | null;
  outlineStatus: OutlineStatus;
  /** What each action was, where this page was shown it. */
  seen: ReadonlyMap<number, SeenLine>;
  /** What each action was, as the host says this seat was shown it. */
  told: ReadonlyMap<number, LogLine>;
  /** The actions the host has been asked about on this connection. */
  toldAsked: ReadonlySet<number>;
  /**
   * Whether a question about the log's lines is out. One goes at a time, and
   * the next run is asked as the answer comes back.
   */
  isToldAsking: boolean;
  /**
   * The live board as this seat was last shown it, which an action landing
   * on it is measured against, which a reading puts back, and which a board
   * that failed is loaded from again.
   */
  livePost: Observation | null;
  /**
   * The boundary that board stands at: the board a connection opened on
   * says, and each action moves it on. An action at or below it is on the
   * board already.
   */
  liveIndex: number | null;
  /**
   * The board a reading last stood on, and where: a step on to the next
   * moment is measured against it.
   */
  readPost: { index: number; post: Observation } | null;
  pending: PendingOrders;
  /** An order refused, or one that never left. */
  matchError: string | null;
  review: ReviewState;
  /** How many readings have come back to live on this page: the dock's guard opens on each. */
  reviewReturns: number;
  /**
   * What went wrong reaching into the past, said until dismissed. It outlives
   * the reading it came from: a reading that could not go on is put back, and
   * the board says why from the live match.
   */
  reviewError: string | null;
}

const LIVE: ReviewState = { phase: "live" };

/** A session that has heard nothing yet; each is its own, maps and all. */
export function createInitialSession(): MatchSessionState {
  return {
    socket: { status: "connecting", hasConnected: false, isRefused: false, stopped: null },
    viewerSlot: undefined,
    spectatorFogActive: null,
    initialBoard: null,
    boardLoad: BOARD_WAITING,
    boardAsk: NO_BOARD_ASKED,
    activeSlot: null,
    turnBegan: null,
    clock: null,
    results: null,
    isResultOpen: false,
    falls: new Map(),
    outline: null,
    outlineStatus: "unasked",
    seen: new Map(),
    told: new Map(),
    toldAsked: new Set(),
    isToldAsking: false,
    livePost: null,
    liveIndex: null,
    readPost: null,
    pending: NO_ORDERS,
    matchError: null,
    review: LIVE,
    reviewReturns: 0,
    reviewError: null,
  };
}

/** The orders the page tracks, by what the seat asked for. */
export type TrackedOrder = "endTurn" | "resign" | { power: ActivatablePowerLevel };

/** Something the page did, as the session hears it. */
export type SessionIntent =
  /** The socket's status changed, and why it stopped, if it stopped for good. */
  | { type: "socket"; status: SocketStatus; stopped: MatchSocketStop | null }
  | { type: "orderSent" }
  | { type: "orderUnsent"; words: string; restore: boolean }
  | { type: "trackedOrderSent"; order: TrackedOrder }
  | { type: "trackedOrderUnsent"; order: TrackedOrder; words: string }
  | { type: "readingBegun" }
  | { type: "seekAsked"; isSent: boolean }
  | { type: "returnAsked"; isSent: boolean }
  | { type: "outlineAsked" }
  | { type: "stepHeld"; step: HeldStep }
  | { type: "heldStepDropped" }
  | { type: "stepsIdle" }
  | { type: "seeking"; isSeeking: boolean }
  | { type: "summariesAsked"; first: number; last: number }
  /** The board could not even be asked for, and why. */
  | { type: "boardFailed"; words: string }
  /** Try again: a board is loading in place of the one that failed. */
  | { type: "boardReloading" }
  /** The session asked the engine for a board (`askBoard`), which numbered it `ticket`. */
  | { type: "boardAsked"; ticket: number; kind: BoardKind; isAgain: boolean }
  /** The engine took the board numbered `ticket`. */
  | { type: "boardTaken"; ticket: number }
  /** How the board numbered `ticket` ended. */
  | { type: "boardEnded"; ticket: number; outcome: BoardEnd }
  | { type: "matchErrorDismissed" }
  | { type: "reviewErrorDismissed" }
  | { type: "resultOpened"; isOpen: boolean }
  | { type: "handBackFailed" }
  | { type: "readingFailed" };

/**
 * Every event the state moves on: a socket frame as it arrived, or an intent.
 * An answer to a seek, and a refusal of one, carry what the session's pacing
 * knew of the seek they answer.
 */
export type SessionEvent =
  | Exclude<MatchWebSocketMessage, ReviewStateMessage | ReviewFailedMessage>
  | (ReviewStateMessage & { isScrub: boolean; lands?: number })
  | (ReviewFailedMessage & { isAnswerComing: boolean })
  | SessionIntent;

/** An action this page saw land, for the page to say. */
export interface SeenLiveAction {
  summary: LogLine | null;
  /** Who the line was made for, and is said to. */
  viewer: Viewer;
  /** The seat that took it, or null for the viewer's own. */
  actorSlot: number | null;
  outcome: SeenOutcome | null;
  /** Whether the board plays the action itself: not while it is being read. */
  isBoardPlaying: boolean;
}

/** What an event asks of the world beyond the state, in order. */
export type SessionEffect =
  /**
   * Hand the engine the action numbered `index`, which it plays on the live
   * board once that board stands at the action before, waiting at the edge
   * during a reading.
   */
  | { type: "applyLive"; index: number; transition: ObservedTransition }
  /** Show a moment of a reading. */
  | {
      type: "showMoment";
      ticket: number;
      transition: SeenAction;
      /** The tile of an action gone to rather than played, for the camera. */
      at: { x: number; y: number } | null;
    }
  /** Take the board out of play, and close the menus spelled against it. */
  | { type: "enterReading"; ticket: number }
  /**
   * End the reading: the engine plays what landed while it was read, and the
   * board is the match as it stands.
   */
  | { type: "exitReading"; ticket: number }
  /** End the reading by playing out the newest action ({@link putBack}). */
  | { type: "landReading"; ticket: number; transition: SeenAction }
  /** Put a refused order's unit back where it was picked up. */
  | { type: "restoreOrder" }
  | { type: "announce"; seen: SeenLiveAction }
  /** Say what a reading heard of the live match, or its way back. */
  | { type: "sayReview"; saying: ReviewSaying }
  /**
   * The pacing of seeks: settle the one an answer says it answers, or drop
   * every seek out. An answer to a seek dropped is passed over as it comes,
   * as it says a seek nothing waits on.
   */
  | { type: "settleSeek"; seek: number }
  | { type: "resetSeeks" }
  /**
   * Ask the engine for a board: the live match at `live`, or the map only.
   * One a frame sends is asked for as the frame comes, before any action
   * sent after it is handed over, so the engine takes them in that order.
   */
  | { type: "askBoard"; map: AwbrnMapDocument; live: LiveBoard | null; isAgain: boolean };

export interface SessionStep {
  state: MatchSessionState;
  effects: SessionEffect[];
}

/** Whether the socket is open. */
export function isConnected(state: Pick<MatchSessionState, "socket">): boolean {
  return state.socket.status === "connected";
}

/** Whether the engine has a board to read: none while one failed or loads again. */
export function hasBoard(state: Pick<MatchSessionState, "boardLoad">): boolean {
  return state.boardLoad.status === "ready";
}

/** How the board failed, while it has: the same object for as long as it stands. */
export function boardFailure(state: Pick<MatchSessionState, "boardLoad">): BoardFailure | null {
  return state.boardLoad.status === "failed" ? state.boardLoad : null;
}

/** Whether the outline is there to step against, and up to date. */
export function isOutlineCurrent(state: MatchSessionState): boolean {
  return state.outline !== null && state.outlineStatus === "current";
}

/**
 * Where the viewer is standing, counted in actions taken: the moment being
 * read, or the end of the outline. Null until the outline has said.
 */
export function currentIndex(state: MatchSessionState): number | null {
  return (
    reviewPosition(state.review)?.index ??
    (state.outline === null ? null : state.outline.length - 1)
  );
}

/** Whether the board is out of play, being read. */
export function isReading(review: ReviewState): review is ReviewOutOfPlay {
  return review.phase !== "live";
}

/**
 * The board to load for the page: the live board as it stands, which a board
 * that failed is loaded from again. Null before a connection has said one.
 */
export function boardToLoad(state: MatchSessionState): Observation | null {
  return state.livePost;
}

/**
 * Whether a question a reading waits on is out. The keys stay live
 * meanwhile, as each press is taken newest wins.
 */
export function isReviewBusy(state: MatchSessionState): boolean {
  const { review } = state;
  return isReading(review) && (review.isBusy || review.isSeeking);
}

/** Whether the viewer's turn came while they read, and is theirs still. */
export function isTurnCameInReview(state: MatchSessionState): boolean {
  const { review } = state;
  if (review.phase === "live" || review.turnPassed === null) return false;
  const { slot } = review.turnPassed;
  return slot === state.viewerSlot && slot === state.activeSlot;
}

/** The day the live match stands on, which the board does not show while read. */
export function liveDay(state: MatchSessionState): number | null {
  return state.livePost?.turn.day ?? null;
}

/** Whether the review keys have no connection to ask with, or no board to show on. */
export function isReviewOffline(state: MatchSessionState): boolean {
  return !isConnected(state) || !hasBoard(state);
}

/**
 * How many actions the match has taken: the one total every count of a
 * reading is out of. Null until the outline or a reading has said.
 */
export function reviewTotal(state: MatchSessionState): number | null {
  // An answer can count further than an outline asked for again, as after
  // a missed action, until the new one comes.
  const said = reviewPosition(state.review)?.total ?? null;
  if (state.outline === null) return said;
  return Math.max(state.outline.length - 1, said ?? 0);
}

/** The moment a reading has on the board, if it has one. */
export function reviewPosition(review: ReviewState): ReviewPosition | null {
  switch (review.phase) {
    case "live":
    case "entering":
      return null;
    case "reading":
    case "returning":
      return review.position;
    default:
      return review satisfies never;
  }
}

/** Who a line is said to. */
/** A line the page said of an action, and whether it had the board before. */
export interface SeenLine {
  summary: LogLine;
  isMeasured: boolean;
}

/**
 * The line for each action, from what the page saw and what the host told
 * it. What the page saw comes first, unless it saw the action without the
 * board before it, which the host always has.
 */
export function logLines(
  seen: ReadonlyMap<number, SeenLine>,
  told: ReadonlyMap<number, LogLine>,
): Map<number, LogLine> {
  const lines = new Map(told);
  for (const [index, line] of seen) {
    if (line.isMeasured || !lines.has(index)) lines.set(index, line.summary);
  }
  return lines;
}

/** Who this page's lines are made for: a seat, or somebody watching. */
export function viewerType(state: Pick<MatchSessionState, "viewerSlot">): Viewer {
  return state.viewerSlot === null ? "watcher" : "seat";
}

/** The seat whose turn it is in the viewer's own board, read from a live board. */
function viewerPlayer(state: MatchSessionState, post: Observation) {
  const slot = state.viewerSlot;
  if (slot === null || slot === undefined) return undefined;
  return post.players.find((player) => Number(player.id) === slot);
}

/**
 * The orders a live board settles: an end of turn by any update the seat is
 * sent, a power once the seat's army shows it running, and a resignation once
 * its army has left. A seat resigns while any seat holds the turn, so the
 * updates after the order speak for others as often as for it.
 */
function settleOrders(state: MatchSessionState, post: Observation): PendingOrders {
  const { pending } = state;
  if (!pending.endTurn && !pending.resign && pending.power === undefined) return pending;
  const army = viewerPlayer(state, post);
  const settled = {
    // Only a seat sends orders, and a seat is sent each action as its own
    // update, so any live action settles its end of turn.
    endTurn: false,
    resign: pending.resign && army?.status === "active",
    power: army !== undefined && army.power_state.type !== "none" ? undefined : pending.power,
  };
  return settled.endTurn === pending.endTurn &&
    settled.resign === pending.resign &&
    settled.power === pending.power
    ? pending
    : settled;
}

/** The reading moved on to `review`, the rest of the state as it was. */
function withReview(state: MatchSessionState, review: ReviewState): MatchSessionState {
  // A reading that ends through here is a return the dock counts; a dropped
  // connection ends one without it, as the dock is not live until it is back.
  const isReturn = state.review.phase !== "live" && review.phase === "live";
  return {
    ...state,
    review,
    reviewReturns: isReturn ? state.reviewReturns + 1 : state.reviewReturns,
  };
}

/** A reading out of play, with what it waits on changed. */
function waiting(review: ReviewOutOfPlay, change: Partial<OutOfPlay>): ReviewOutOfPlay {
  return { ...review, ...change };
}

/**
 * A way back to live that will not come: the reading stays on the moment it
 * was on, or, with none shown, on the board as it was taken out of play.
 */
function unreturned(review: ReviewOutOfPlay): ReviewOutOfPlay {
  if (review.phase !== "returning") return review;
  const { position, ...rest } = review;
  return position === null
    ? { ...rest, phase: "entering" }
    : { ...rest, phase: "reading", position };
}

/** Nothing for this event to do in this phase. */
function ignored(state: MatchSessionState): SessionStep {
  return { state, effects: [] };
}

/**
 * The ask for a board: the live match at `live`, or the map only. The kind
 * of board on screen asked for again keeps its view. The map only, sent
 * again, as after a fogged match's watcher reconnects, has nothing new to
 * draw, and is not asked for at all.
 */
function askFor(
  state: MatchSessionState,
  map: AwbrnMapDocument,
  live: LiveBoard | null,
): SessionEffect[] {
  const isAgain = state.boardAsk.shown === (live === null ? "map" : "live");
  return live === null && isAgain ? [] : [{ type: "askBoard", map, live, isAgain }];
}

/**
 * A reading's step for the board asked for last, named by the engine's number
 * for it as the reducer decides the step: a step decided before a board is
 * asked for in its place names the board it was decided on. With no board
 * asked for there is nothing to read or hand back, and no step.
 */
function onBoard(
  state: MatchSessionState,
  effect:
    | { type: "enterReading" }
    | { type: "exitReading" }
    | { type: "landReading"; transition: SeenAction }
    | Omit<Extract<SessionEffect, { type: "showMoment" }>, "ticket">,
): SessionEffect[] {
  const { ticket } = state.boardAsk;
  return ticket === null ? [] : [{ ...effect, ticket }];
}

/**
 * The board asked for last was taken: the next of its kind keeps its view,
 * one opened afresh opens on the player's army, and one loaded in place of
 * one that failed lets the keys go. Once for each board.
 */
function boardTaken(state: MatchSessionState, outcome: "taken" | "opened"): MatchSessionState {
  const { boardAsk } = state;
  if (boardAsk.outcome !== "asked") return { ...state, boardAsk: { ...boardAsk, outcome } };
  return {
    ...state,
    // The first board, or one in place of one that failed, lets the keys go.
    boardLoad:
      state.boardLoad.status === "reloading" || state.boardLoad.status === "waiting"
        ? BOARD_READY
        : state.boardLoad,
    boardAsk: {
      ...boardAsk,
      outcome,
      shown: boardAsk.kind,
      openings: boardAsk.isAgain ? boardAsk.openings : boardAsk.openings + 1,
    },
  };
}

/**
 * The board could not be loaded, and why. Nothing is on screen to keep the
 * view of, and a reading has no board left to hand back to: it ends, and so
 * does every seek it had out.
 */
function boardFailed(state: MatchSessionState, words: string, boardAsk: BoardAsk): SessionStep {
  const failed: MatchSessionState = {
    ...state,
    boardLoad: { status: "failed", words, hasOpened: boardAsk.outcome === "broken" },
    boardAsk: { ...boardAsk, shown: null },
  };
  const { review } = state;
  switch (review.phase) {
    case "live":
      return { state: failed, effects: [] };
    case "entering":
    case "reading":
    case "returning":
      return { state: withReview(failed, LIVE), effects: [{ type: "resetSeeks" }] };
    default:
      return review satisfies never;
  }
}

/**
 * The reading ended and the board goes back to play, with the newest live
 * board the page holds put on it: at once, or once the newest action a last
 * step forward reached (`landing`) has played out. The way back is said
 * here, once.
 */
function putBack(
  state: MatchSessionState,
  landing: { index: number; transition: SeenAction } | null = null,
): SessionStep {
  const { review } = state;
  const turn = review.phase === "live" ? null : review.turnPassed;
  return {
    state: withReview(state, LIVE),
    effects:
      landing === null
        ? [
            ...onBoard(state, { type: "exitReading" }),
            { type: "sayReview", saying: { kind: "back", turn } },
          ]
        : [
            ...onBoard(state, { type: "landReading", transition: landing.transition }),
            { type: "sayReview", saying: { kind: "landed", index: landing.index } },
          ],
  };
}

/** One action as it landed, for a seat or somebody watching an open match. */
function liveAction(
  state: MatchSessionState,
  message: Extract<SessionEvent, { type: "playerUpdate" | "spectatorState" }>,
): SessionStep {
  const { index, boundary, transition } = message;
  // An action the board already holds is not put on it twice. One socket
  // keeps its order, so this is a guard, not a path.
  if (state.liveIndex !== null && index <= state.liveIndex) return { state, effects: [] };
  const viewer = viewerType(state);
  // The board the page holds is the one before this action only when no
  // action was missed between them.
  const pre = state.liveIndex === index - 1 ? state.livePost : null;
  const summary = seenLogLine(transition, pre, viewer);
  const actor = boundary.actingSlot;
  const announce: SessionEffect = {
    type: "announce",
    seen: {
      summary,
      viewer,
      actorSlot: actor === null || actor === state.viewerSlot ? null : actor,
      outcome: seenActionOutcome(transition, pre, viewer),
      // A reading holds the board's moments back, power and all.
      isBoardPlaying: state.review.phase === "live",
    },
  };

  // The action comes with where it sits in the log: the outline grows by it,
  // and one further on than the outline reaches says an action was missed,
  // so the outline is asked for again. An outline still on its way already
  // counts everything sent before it, as the socket keeps its order.
  let { outline, outlineStatus } = state;
  if (outline !== null && outlineStatus === "current") {
    if (index > outline.length) outlineStatus = "unasked";
    else if (index === outline.length) outline = [...outline, boundary];
  }
  // An outline the host could not give is asked for again as the match
  // moves, once an action, rather than left stale until a reconnect.
  if (outlineStatus === "failed") outlineStatus = "unasked";

  // A turn that passes while the board is out of play is kept by the
  // reading: the viewer's own is said at once, another's with the way back.
  const day = transition.post.turn.day;
  const isTurnPassing =
    state.livePost !== null &&
    (message.activePlayerSlot !== state.activeSlot || day !== state.livePost.turn.day);
  const turnBegan = isTurnPassing || state.livePost === null ? index : state.turnBegan;
  let { review } = state;
  const sayings: SessionEffect[] = [];
  if (review.phase !== "live" && isTurnPassing) {
    review = waiting(review, { turnPassed: { slot: message.activePlayerSlot, day } });
    if (message.activePlayerSlot === state.viewerSlot) {
      sayings.push({ type: "sayReview", saying: { kind: "turnCame", day } });
    }
  }

  let seen = state.seen;
  if (summary !== null) {
    // A line measured against the board before it can name what the action
    // took off the board; one seen without that board cannot.
    const next = new Map(seen);
    next.set(index, { summary, isMeasured: pre !== null });
    seen = next;
  }

  return {
    state: {
      ...state,
      activeSlot: message.activePlayerSlot,
      turnBegan,
      outline,
      outlineStatus,
      seen,
      falls: recordFalls(state.falls, transition.post, false),
      livePost: transition.post,
      liveIndex: index,
      pending: settleOrders(state, transition.post),
      review,
    },
    // Handed over to the engine, which plays it on the board that stands at
    // the action before it. A failed board takes none: the board loaded in
    // its place, on Try again, is the live board as it stands, so it holds
    // them already, and the engine need not keep them meanwhile.
    effects:
      state.boardLoad.status === "failed"
        ? [announce, ...sayings]
        : [announce, ...sayings, { type: "applyLive", index, transition }],
  };
}

/** An answer to a seek: a moment of the reading, or the way back from it. */
function reviewAnswered(
  state: MatchSessionState,
  message: ReviewStateMessage & { isScrub: boolean; lands?: number },
): SessionStep {
  const { review } = state;
  switch (review.phase) {
    case "live":
      // An answer to a reading the page has already ended is never put on a
      // board that is live again; it only lets the next seek go.
      return { state, effects: [{ type: "settleSeek", seek: message.seek }] };
    case "entering":
    case "reading":
    case "returning":
      break;
    default:
      return review satisfies never;
  }
  const settled = waiting(review, { isBusy: false });
  const { arrival } = message;
  if (arrival === null) {
    // A fogged match has no public board, so somebody holding no seat in it
    // has no earlier board to be shown either, nor the way back.
    return {
      state: { ...withReview(state, unreturned(settled)), reviewError: FOG_REVIEW_WORDS },
      effects: [{ type: "resetSeeks" }],
    };
  }
  // A step carries its board as its action's post-state, and a jump the
  // board alone.
  const observation = arrivalBoard(arrival);
  // A dragged scrubber passes over moments rather than watching them, so even
  // the one action after the last is shown as a position. So does a jump
  // back to live; a step forward to it watches the newest action.
  const transition = message.isScrub || arrival.kind === "jump" ? null : arrival.transition;
  const seen = seenRead(state, message.index, transition);
  if (settled.phase === "returning") {
    // The match as it stands goes on the board; a step pressed during the
    // trip back waits behind it. The newest action plays out only as the
    // step asked: onto the action it expected (`lands`), from the moment
    // before it. Any other board would play it twice or skip actions, and
    // jumps instead.
    const isStep =
      transition !== null &&
      message.lands === message.index &&
      settled.position?.index === message.index - 1;
    const back = putBack(
      { ...state, seen, livePost: observation },
      isStep ? { index: message.index, transition } : null,
    );
    return {
      state: back.state,
      effects: [...back.effects, { type: "settleSeek", seek: message.seek }],
    };
  }
  const { isBusy, isSeeking, heldStep, turnPassed } = settled;
  return {
    state: {
      ...withReview(state, {
        phase: "reading",
        position: { index: message.index, total: message.latestIndex },
        isBusy,
        isSeeking,
        heldStep,
        turnPassed,
      }),
      seen,
      readPost: { index: message.index, post: observation },
    },
    effects: [
      ...onBoard(state, {
        type: "showMoment",
        transition: transition ?? { post: observation, events: [] },
        // A drag passes too many to chase, and a step played is followed.
        at: message.isScrub || transition !== null ? null : actionTile(state, message.index),
      }),
      { type: "settleSeek", seek: message.seek },
    ],
  };
}

/** Where the log says the action that reached moment `index` took place. */
function actionTile(state: MatchSessionState, index: number): { x: number; y: number } | null {
  const line = sessionTurnLog(state)?.[index]?.summary;
  return line && "tile" in line ? line.tile : null;
}

/**
 * The log as a reading watched the action numbered `index`: the line the
 * page saw land says at least as much as the same action read back.
 */
function seenRead(
  state: MatchSessionState,
  index: number,
  transition: SeenAction | null,
): ReadonlyMap<number, SeenLine> {
  if (transition === null) return state.seen;
  const pre = state.readPost?.index === index - 1 ? state.readPost.post : null;
  const summary = seenLogLine(transition, pre, viewerType(state));
  if (summary === null || state.seen.get(index)?.isMeasured) return state.seen;
  const next = new Map(state.seen);
  next.set(index, { summary, isMeasured: pre !== null });
  return next;
}

/**
 * A question about the past that went unanswered. It leaves every order as
 * it stands, and decides what becomes of the reading (`afterReviewFailed`).
 */
function reviewRefused(
  state: MatchSessionState,
  event: ReviewFailedMessage & { isAnswerComing: boolean },
): SessionStep {
  const base: MatchSessionState =
    event.request === "reviewOutline" ? { ...state, outlineStatus: "failed" } : state;
  const { review } = base;
  switch (review.phase) {
    case "live":
      // The reading the question belonged to is over: there is nothing left
      // to put back or to tell.
      return ignored(base);
    case "entering":
    case "reading":
    case "returning":
      break;
    default:
      return review satisfies never;
  }
  const plan = afterReviewFailed(event, {
    isReviewing: true,
    hasHeldStep: review.heldStep !== null,
    wasReturning: review.phase === "returning",
    isReviewShown: reviewPosition(review) !== null,
    isAnswerComing: event.isAnswerComing,
  });
  if (plan === null) return ignored(base);
  const held = waiting(review, {
    heldStep: plan.dropHeldStep ? null : review.heldStep,
    isBusy: plan.releaseKeys ? false : review.isBusy,
  });
  // A way back still out is read by its own answer; one that will not come
  // puts the board back here (`afterReviewFailed`).
  if (!plan.putBack) {
    return { state: { ...withReview(base, held), reviewError: plan.words }, effects: [] };
  }
  const back = putBack(withReview(base, held));
  return { state: { ...back.state, reviewError: plan.words }, effects: back.effects };
}

/**
 * A change to what a reading out of play waits on, for an intent that only
 * means something while the board is out of play. A live board has no step
 * held, no key busy and no drag out: the intent is ignored there.
 */
function whileOutOfPlay(
  state: MatchSessionState,
  change: (review: ReviewOutOfPlay) => Partial<OutOfPlay>,
): SessionStep {
  const { review } = state;
  switch (review.phase) {
    case "live":
      return ignored(state);
    case "entering":
    case "reading":
    case "returning":
      return { state: withReview(state, waiting(review, change(review))), effects: [] };
    default:
      return review satisfies never;
  }
}

/** The pure step of the session: what one event does to the state. */
export function reduceSession(state: MatchSessionState, event: SessionEvent): SessionStep {
  const step = (next: MatchSessionState, effects: SessionEffect[] = []): SessionStep => ({
    state: next,
    effects,
  });
  switch (event.type) {
    // ----------------------------------------------------------- frames
    case "initialBoard": {
      // A board sent afresh, on a connection or a hotseat handoff: what the
      // page measures the next action against and counts it on from. The
      // engine is asked for it as it comes, in place of one that failed too.
      const opening = event.gameState?.observation ?? null;
      const next: MatchSessionState = {
        ...state,
        boardLoad: state.boardLoad.status === "failed" ? { status: "reloading" } : state.boardLoad,
        initialBoard: event,
        activeSlot: event.gameState?.activePlayerSlot ?? null,
        turnBegan: event.gameState?.latestIndex ?? null,
        livePost: opening,
        liveIndex: event.gameState?.latestIndex ?? null,
        falls: opening ? recordFalls(state.falls, opening, true) : state.falls,
      };
      const ask = askFor(
        next,
        event.map,
        event.gameState && {
          observation: event.gameState.observation,
          index: event.gameState.latestIndex,
        },
      );
      const { review } = state;
      switch (review.phase) {
        case "live":
          return step(next, ask);
        case "entering":
        case "reading":
        case "returning":
          // A connection that opens has ended any reading already, so this is
          // a hotseat handoff over the same socket. The reading was the last
          // seat's, and in a fogged match it shows what the next seat may not
          // see: it ends, with its seeks, and the engine lets it go before
          // the new board comes.
          return step(withReview(next, LIVE), [
            { type: "resetSeeks" },
            ...onBoard(state, { type: "exitReading" }),
            ...ask,
          ]);
        default:
          return review satisfies never;
      }
    }
    case "connected": {
      // A connection, or a hotseat handoff to another seat of the same
      // viewer, which closes the turn with this frame rather than an update.
      // Another seat's log is not this one's: what the last seat saw or was
      // told says "your" of that seat's army, and so does the board it last
      // read back.
      const isNewSeat = event.slotIndex !== state.viewerSlot;
      return step({
        ...state,
        reviewError: null,
        matchError: null,
        pending: NO_ORDERS,
        viewerSlot: event.slotIndex,
        // The outline is asked for once on each connection.
        outlineStatus: state.outlineStatus === "asked" ? "asked" : "unasked",
        // A question about the lines still out on this socket keeps the next
        // waiting, whoever it was for: its answer lets the next one go. A
        // connection that dropped has already let it go.
        toldAsked: new Set(),
        ...(isNewSeat ? { seen: new Map(), told: new Map(), readPost: null } : {}),
        // The notice comes before this frame and only ever to a watcher, so a
        // seat here means an earlier notice has gone stale.
        spectatorFogActive: event.slotIndex === null ? state.spectatorFogActive : null,
      });
    }
    case "spectatorNotice":
      return step({ ...state, spectatorFogActive: event.fogActive });
    case "clock":
      return step({ ...state, clock: event });
    case "error":
      // An order refused. A question about the past is never answered with an
      // error, so what the page has asked about it stands.
      return step({ ...state, pending: NO_ORDERS, matchError: event.message }, [
        { type: "restoreOrder" },
      ]);
    case "matchOver":
      return step({ ...state, pending: NO_ORDERS, results: event.results, isResultOpen: true });
    case "playerUpdate":
    case "spectatorState":
      return liveAction(state, event);
    case "reviewOutline":
      return step({
        ...state,
        outline: event.boundaries,
        outlineStatus: "current",
      });
    case "reviewSummaries": {
      // Every question about the lines is answered, so the next run can go.
      const answered = { ...state, isToldAsking: false };
      // Lines said to another seat, or to a seat when this page watches, are
      // not this page's. A run that was not said goes on saying who acted.
      if (event.slotIndex !== state.viewerSlot) return step(answered);
      if (event.outcome !== "said" || event.lines.length === 0) return step(answered);
      const told = new Map(state.told);
      for (const { index, summary } of event.lines) told.set(index, summary);
      return step({ ...answered, told });
    }
    case "reviewState":
      return reviewAnswered(state, event);
    case "reviewFailed":
      return reviewRefused(state, event);
    case "ack":
      return step(state);

    // ----------------------------------------------------------- intents
    case "socket": {
      const isOpen = event.status === "connected";
      const socket: SocketHistory = {
        status: event.status,
        hasConnected: state.socket.hasConnected || isOpen,
        // A socket that fails before any opened was refused; one that opens
        // was not, and one disabled, for somebody signed out, did not fail.
        isRefused: isOpen ? false : event.status === "disconnected" || state.socket.isRefused,
        stopped: event.stopped,
      };
      if (isOpen || !isConnected(state)) return step({ ...state, socket });
      // A connection that dropped took the reading with it, and every
      // question out on it: the board is rebuilt from the snapshot the next
      // connection opens with, which asks for the outline again. With no
      // reading, the engine has nothing to give back.
      const isReading = state.review.phase !== "live";
      return step(
        {
          ...state,
          socket,
          pending: NO_ORDERS,
          outline: null,
          outlineStatus: "unasked",
          isToldAsking: false,
          // A drop is no return to live: nothing is said, and none counted.
          review: isReading ? LIVE : state.review,
        },
        [{ type: "resetSeeks" }, ...(isReading ? onBoard(state, { type: "exitReading" }) : [])],
      );
    }
    case "orderSent":
      return step({ ...state, matchError: null });
    case "orderUnsent":
      return step(
        { ...state, matchError: event.words },
        event.restore ? [{ type: "restoreOrder" }] : [],
      );
    case "trackedOrderSent": {
      const { order } = event;
      const pending =
        order === "endTurn"
          ? { ...state.pending, endTurn: true }
          : order === "resign"
            ? { ...state.pending, resign: true }
            : { ...state.pending, power: order.power };
      return step({ ...state, pending, matchError: null });
    }
    case "trackedOrderUnsent": {
      const { order } = event;
      const pending =
        order === "endTurn"
          ? { ...state.pending, endTurn: false }
          : order === "resign"
            ? { ...state.pending, resign: false }
            : { ...state.pending, power: undefined };
      return step({ ...state, pending, matchError: event.words });
    }
    case "readingBegun": {
      const { review } = state;
      // No board, no reading of one: a board that failed is loaded again,
      // and opens, first.
      if (!hasBoard(state)) return ignored(state);
      switch (review.phase) {
        case "live":
          return step(
            withReview(state, {
              phase: "entering",
              isBusy: false,
              isSeeking: false,
              heldStep: null,
              turnPassed: null,
            }),
            onBoard(state, { type: "enterReading" }),
          );
        case "entering":
        case "reading":
        case "returning":
          // The board is out of play already.
          return ignored(state);
        default:
          return review satisfies never;
      }
    }
    case "seekAsked": {
      const next = { ...state, reviewError: event.isSent ? null : REVIEW_UNREACHABLE };
      return event.isSent ? whileOutOfPlay(next, () => ({ isBusy: true })) : step(next);
    }
    case "returnAsked": {
      const { review } = state;
      // A way back that never left changes nothing.
      if (!event.isSent) return ignored(state);
      switch (review.phase) {
        case "live":
        case "returning":
          // Only a reading has a way back to ask for, and only one.
          return ignored(state);
        case "entering":
        case "reading":
          // Leaving cancels a step still held for the outline: the board
          // must not enter the reading after the viewer asked to leave it.
          return step(
            withReview(state, {
              ...review,
              phase: "returning",
              position: reviewPosition(review),
              heldStep: null,
            }),
          );
        default:
          return review satisfies never;
      }
    }
    case "outlineAsked":
      return step({ ...state, outlineStatus: "asked" });
    case "stepHeld":
      return whileOutOfPlay(state, () => ({ heldStep: event.step, isBusy: true }));
    case "heldStepDropped":
      return whileOutOfPlay(state, () => ({ heldStep: null }));
    case "stepsIdle": {
      const { review } = state;
      // A step that found nowhere to go, or a seek that could not leave, from
      // a reading with no moment shown and no seek out, as one held for an
      // outline that ends where the board already stands: the board would
      // wait out of play with nothing coming to it, so it goes back.
      if (review.phase === "entering" && !review.isSeeking && review.heldStep === null) {
        return putBack(state);
      }
      return whileOutOfPlay(state, () => ({ isBusy: false }));
    }
    case "seeking":
      return whileOutOfPlay(state, () => ({ isSeeking: event.isSeeking }));
    case "summariesAsked": {
      const toldAsked = new Set(state.toldAsked);
      for (let index = event.first; index <= event.last; index += 1) toldAsked.add(index);
      return step({ ...state, toldAsked, isToldAsking: true });
    }
    case "boardFailed":
      // The ask itself threw, so no board is numbered: news of the board
      // asked for before is passed over.
      return boardFailed(state, event.words, {
        ...state.boardAsk,
        ticket: null,
        outcome: "refused",
      });
    case "boardReloading": {
      // The live board as it stands, every action since included: they had
      // no board to go on. The engine drops what it still held for the
      // failed board up to the number it stands at, and plays what came after.
      const { initialBoard } = state;
      if (state.boardLoad.status !== "failed" || initialBoard === null) return ignored(state);
      const { gameState } = initialBoard;
      const live = gameState && {
        observation: boardToLoad(state) ?? gameState.observation,
        index: state.liveIndex ?? gameState.latestIndex,
      };
      const next: MatchSessionState = { ...state, boardLoad: { status: "reloading" } };
      return step(next, askFor(next, initialBoard.map, live));
    }
    case "boardAsked":
      return step({
        ...state,
        boardAsk: {
          ...state.boardAsk,
          ticket: event.ticket,
          kind: event.kind,
          isAgain: event.isAgain,
          outcome: "asked",
        },
      });
    case "boardTaken":
      // Once, and only for the board asked for last: one that opened first
      // has been taken already.
      return event.ticket === state.boardAsk.ticket && state.boardAsk.outcome === "asked"
        ? step(boardTaken(state, "taken"))
        : ignored(state);
    case "boardEnded": {
      if (event.ticket !== state.boardAsk.ticket) return ignored(state);
      const { outcome } = event;
      switch (outcome.kind) {
        case "opened":
          return step(boardTaken(state, "opened"));
        case "superseded":
          return step({ ...state, boardAsk: { ...state.boardAsk, outcome: "superseded" } });
        case "failed":
        case "refused":
        case "broken":
          return boardFailed(state, outcome.words, { ...state.boardAsk, outcome: outcome.kind });
        default:
          return outcome satisfies never;
      }
    }
    case "matchErrorDismissed":
      return step({ ...state, matchError: null });
    case "reviewErrorDismissed":
      return step({ ...state, reviewError: null });
    case "resultOpened":
      return step({ ...state, isResultOpen: event.isOpen });
    case "handBackFailed":
      return step({ ...state, reviewError: REVIEW_RESTORE_FAILED });
    case "readingFailed":
      return step({ ...state, reviewError: REVIEW_FAILED_WORDS });
    default:
      return event satisfies never;
  }
}

const turnLogs = new WeakMap<object, { key: unknown[]; log: LogBoundary[] }>();

/**
 * The live match's log: the outline, with what this page saw each action do
 * and what the host told it. Null until the outline has come.
 */
export function sessionTurnLog(state: MatchSessionState): LogBoundary[] | null {
  const { outline, seen, told } = state;
  if (outline === null) return null;
  const memo = turnLogs.get(outline);
  if (memo && memo.key[0] === seen && memo.key[1] === told) return memo.log;
  const log = withSeenActions(turnLogBoundaries(outline), logLines(seen, told));
  turnLogs.set(outline, { key: [seen, told], log });
  return log;
}

/**
 * The seat whose own actions the log passes over: the viewer's, live and on
 * their turn, when what they look up is the turn before it.
 */
export function passedOverSlot(state: MatchSessionState): number | null {
  const slot = state.viewerSlot ?? null;
  return slot === state.activeSlot && !isReading(state.review) ? slot : null;
}

/**
 * The run of the shown turn's log the host has not said and has not been
 * asked about, or null where there is none to ask. A seat that loads the
 * page after its opponent's turn reads that turn here, and so does somebody
 * watching an open match; a fogged one is told nothing.
 */
export function summariesQuestion(
  state: MatchSessionState,
): { first: number; last: number } | null {
  if (!isConnected(state) || state.viewerSlot === undefined || state.isToldAsking) return null;
  // A fogged match's watcher has no outline to ask from (`isOutlineWanted`).
  const log = sessionTurnLog(state);
  const at = currentIndex(state);
  if (log === null || at === null) return null;
  // A line the page read back without the board before it is shown only
  // until the host says it, so it is asked as if nothing were shown.
  const isReadBack = (index: number) =>
    state.seen.get(index)?.isMeasured === false && !state.told.has(index);
  const unsaid = turnLines(log, at, passedOverSlot(state))
    .filter(
      (line) =>
        (line.summary === null || isReadBack(line.index)) && !state.toldAsked.has(line.index),
    )
    .map((line) => line.index);
  if (unsaid.length === 0) return null;
  // A turn longer than one question takes is asked in turn: one run is out
  // at a time (`isToldAsking`), and the next goes as its answer comes back.
  const first = Math.min(...unsaid);
  return { first, last: Math.min(Math.max(...unsaid), first + MAX_SUMMARY_SPAN - 1) };
}

/**
 * Whether the outline is to be asked for now: once the host has said who is
 * watching, once on each connection, and again after an action was missed. A
 * watcher of a fogged match is shown no earlier board, so not its outline.
 */
export function isOutlineWanted(state: MatchSessionState): boolean {
  return (
    isConnected(state) &&
    state.viewerSlot !== undefined &&
    state.spectatorFogActive !== true &&
    state.outlineStatus === "unasked"
  );
}

/** One boundary asked of the host, `null` being the match as it stands. */
export interface ReviewSeek {
  index: number | null;
  /** A scrubbed one is passed over rather than watched. */
  isScrub: boolean;
  /** For the way back asked as a step, the newest action as it was pressed. */
  lands?: number;
}
