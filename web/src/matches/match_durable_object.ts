import { DurableObject } from "cloudflare:workers";
import { drizzle, DrizzleSqliteDODatabase } from "drizzle-orm/durable-sqlite";
import { drizzle as drizzleD1 } from "drizzle-orm/d1";
import { migrate } from "drizzle-orm/durable-sqlite/migrator";
import { and, asc, count, eq, isNull } from "drizzle-orm";
import { WasmMatch, WasmMatchReview } from "#/wasm/awbrn_server.js";
import type { GameCommand, MatchResults, StoredActionEvent } from "#/wasm/awbrn_server.js";
import {
  initialMatchConnectionMessages,
  MATCH_SOCKET_SUPERSEDED,
  matchClockMessage,
  normalizeCaughtError,
  ok,
  parseReviewRequest,
  reviewAnswer,
  reviewRefusal,
  type MatchGameState,
  type MatchResult,
  type WasmActionResponse,
} from "./match_protocol";
import { matchSetupSchema } from "./schemas";
import type { MatchCreateResponse, MatchSetup } from "./schemas";
import type {
  ReviewRequest,
  ReviewSummariesMessage,
  ReviewSummariesRequest,
} from "./match_protocol";
import { SeatSummaries } from "./seat_summaries.ts";
import migrations from "../../drizzle/match/migrations";
import { matchEventsTable } from "#/db/match.ts";
import { matchResults, matches } from "#/db/global.ts";
import { getRequestSession } from "#/auth/auth.server.ts";
import { resolveActor } from "#/auth/actor.server.ts";
import { matchViewAnyGrant } from "./match_authz.ts";
import { canViewMatch } from "./match_visibility.ts";
import { ownedSlotIndices, selectOwnedPerspectiveSlot } from "./hotseat.ts";
import { matchResultRows } from "./match_completion.ts";
import { uploadMatchReplay } from "./replay_archive.ts";
import { newMatchRngSeed } from "./match_seed.ts";
import { getMatchmakerStub } from "#/matchmaking/matchmaker_service.ts";
import { getRatingsStub } from "#/matchmaking/ratings_service.ts";
import {
  advanceClockProgress,
  commandEndsTurn,
  commandLeavesMatch,
  isSameClock,
  readClockProgress,
  startClockProgress,
} from "./match_clock.ts";
import type { ClockAction, ClockProgress, MatchClockState } from "./match_clock.ts";
import { turnFromClock, turnPublicationUpdate, type PublishedTurn } from "./turn_publication.ts";
import { getPlayerStubFrom } from "#/players/player_service.ts";
import { BUILD_ID, closeStale, isSameBuild, staleUpgrade } from "#/build_id.ts";
import {
  admitSocketMessage,
  closeSocket,
  messageLength,
  NamedBudgets,
  SOCKET_TOO_MANY_MESSAGES,
  SocketBudgets,
  TokenBucket,
  type MessageRate,
} from "#/sockets/socket_limits.ts";

interface WebSocketAttachment {
  userId: string;
  slotIndex: number | null;
  /** When the socket was opened, so a person's oldest can be told apart. */
  openedAt: number;
  /**
   * The boundary this socket last read the match's past at, or `null` while
   * it reads the match as it stands. Whether its next question is a step is
   * asked from here, not from wherever another viewer left the review.
   */
  reviewIndex: number | null;
  /** The build that accepted the socket, or `null` for one from before builds were kept. */
  buildId: string | null;
}

type MatchEvent =
  | { kind: "setup"; payload: MatchSetup }
  | { kind: "action"; payload: StoredActionEvent };

function parseMatchEvent(row: { kind: string; payload: unknown }): MatchEvent | null {
  switch (row.kind) {
    case "setup": {
      const result = matchSetupSchema.safeParse(row.payload);
      return result.success ? { kind: "setup", payload: result.data } : null;
    }
    case "action":
      // The engine wrote the row and reads it back, so it is taken at its
      // word. What the durable object reads out of it is guarded where it is
      // read, in `clockActionFromPayload`.
      return { kind: "action", payload: row.payload as StoredActionEvent };
    default:
      return null;
  }
}

/** The clock's reading of one recorded action, or null for a row it cannot read. */
function clockActionFromPayload(payload: unknown, at: number): ClockAction | null {
  const event = payload as Partial<StoredActionEvent> | null | undefined;
  const command = event?.command;
  if (typeof event?.player !== "number" || command === undefined) {
    return null;
  }
  return {
    slotIndex: event.player,
    endsTurn: commandEndsTurn(command),
    leavesMatch: commandLeavesMatch(command),
    at,
  };
}

/**
 * Turns the server plays for its own seats in one wake.
 *
 * A drain almost always ends at a person: a lobby keeps a seat for its host,
 * so the turn comes back within one lap of the table. The bound is for the
 * match that has lost its last person to an elimination and is now the server
 * playing itself, which is a match that has to finish without spending one
 * invocation's whole budget doing it. What is left over is picked up on the
 * next wake, which `nextWakeAt` asks for.
 */
const MAX_AI_TURNS_PER_WAKE = 16;

/**
 * The most sockets one person keeps open on one match: enough for a few tabs.
 * Every socket is answered on each broadcast and hibernates with the match,
 * so a person who keeps opening more has their oldest closed.
 */
const MAX_SOCKETS_PER_USER = 4;

/**
 * The most sockets somebody with no seat keeps open on one match. A watcher
 * has nothing to play, so a couple of tabs is plenty, and a crowd of
 * accounts takes twice as many to fill the match's room for watchers.
 */
const MAX_SOCKETS_PER_WATCHER = 2;

/**
 * The most sockets a match keeps for people who hold no seat in it. Every
 * one of them is sent each action, so a match with room for any number would
 * be as slow as its crowd made it. A seat is always let in.
 */
const MAX_WATCHER_SOCKETS = 100;

/**
 * The longest message a match reads, in characters. An order or a question
 * about the past is well under a kilobyte; one far over this is not from the
 * site's page, and reading it would hold up everyone else's.
 */
const MAX_MESSAGE_LENGTH = 16 * 1024;

/**
 * What one socket may send at all, read or not. It is checked before a
 * message is read, and is well over what the page sends: an order as a person
 * gives it, and questions about the past no closer together than its
 * `SEEK_GAP_MS` (`match_session.ts`), with the log lines for what they show.
 * A socket that sends more is closed.
 */
const SOCKET_MESSAGE_RATE: MessageRate = { burst: 80, perSecond: 40 };

/**
 * What one seat's socket may send that is not a question about the past:
 * orders, and anything that cannot be read. Past it the socket is closed.
 */
const SEAT_ORDER_RATE: MessageRate = { burst: 40, perSecond: 20 };

/**
 * The same for a watcher's socket. A watcher has no orders to give, so all
 * of these are refused, and the page sends none.
 */
const WATCHER_ORDER_RATE: MessageRate = { burst: 10, perSecond: 5 };

/**
 * The questions about the past answered for one person, across every socket
 * they hold, seat or not. A drag on the page asks at most ten moments a
 * second, and the log lines for what it shows, so this is above it with room.
 * Past it the question is refused as one that failed, and the socket is not
 * closed: a page that asks too quickly is told no, and asks again.
 */
const REVIEW_RATE: MessageRate = { burst: 60, perSecond: 30 };

/**
 * The moments of the past, and outlines, that everyone watching is shown
 * between them.
 *
 * A moment can replay a few dozen actions, and the match answers one message
 * at a time, so watchers asking as fast as they can would hold up the seats'
 * orders behind them however many sockets each is held to. Past this budget a
 * watcher's question is refused as one that failed, and the match plays on.
 * The seats' own questions are not counted against it. Three watchers
 * dragging at once, each at the page's ten moments a second, fit within it.
 */
const WATCHERS_SEEK_RATE: MessageRate = { burst: 90, perSecond: 30 };

/**
 * The runs of a seat's log that everyone watching is told between them. A
 * run can replay a few hundred actions, so they have a budget of their own,
 * far smaller: the page asks one run at a time, and a new one only as a drag
 * reaches lines it has not been told.
 */
const WATCHERS_SUMMARIES_RATE: MessageRate = { burst: 12, perSecond: 6 };

/**
 * The longest question about the past a match reads as one, in characters.
 * The page's are a few dozen; one padded past this is not from the page, and
 * is counted as an order is, so a socket that keeps sending them is closed.
 */
const MAX_QUESTION_LENGTH = 256;

/**
 * How long a match waits before playing a turn the server still owes.
 *
 * That is a turn it could not fit in one wake, or one that failed after a
 * person's command. A couple of seconds finishes an unattended endgame at a
 * pace nobody is waiting on. A turn that fails in a settle waits on the
 * settle backoff instead.
 */
const AI_TURN_ALARM_DELAY_MS = 2_000;

/** Retry delay for an unwritten result. */
const RESULT_ALARM_DELAY_MS = 10_000;

/** The first delay after a failed settle, which the platform's own retry starts at. */
const RETRY_BASE_MS = 2_000;

/** The longest a match waits to be looked at again after a failed settle. */
const MAX_RETRY_DELAY_MS = 5 * 60_000;

/**
 * How many times the platform retries an alarm handler that throws.
 *
 * It backs off from two seconds and then gives the alarm up for good, so the
 * last attempt is the last chance to leave one armed.
 */
const PLATFORM_ALARM_RETRIES = 6;

/** Marks the global database as holding this match's result. */
const RESULTS_RECORDED_KEY = "resultsRecorded";

/** The turn the global database was last told this match is on. */
const TURN_PUBLISHED_KEY = "turnPublished";

/** Wakes left for a ranked matchmaker that has not taken the wake yet. */
const MATCHMAKER_WAKE_KEY = "matchmakerWake";

/** How many wakes the pool's rating writer still owes. */
const RATINGS_WAKE_KEY = "ratingsWake";

/** How many times a refused ranked matchmaker wake is sent again. */
const MATCHMAKER_WAKE_ATTEMPTS = 6;

/**
 * Settles that failed in a row, which the retry delay is read from.
 *
 * It is kept in the durable object's own storage rather than in memory or in
 * the event log: the count has to survive the eviction or reset that a failure
 * may itself cause, and it is how the match is being run rather than anything
 * that happened in it.
 */
const SETTLE_FAILURES_KEY = "settleFailures";

/**
 * How long to wait before looking at a match that would not settle.
 *
 * The delay doubles with each failure. A deadline that has already passed is
 * what woke the alarm in the first place, so waking on it again would be a
 * loop that never backs off and never gets anywhere.
 */
function retryDelayMs(failures: number): number {
  return Math.min(RETRY_BASE_MS * 2 ** Math.max(0, failures - 1), MAX_RETRY_DELAY_MS);
}

/** Where a settle was reached from, which decides what a failure may do. */
interface SettleContext {
  /** True when the durable object woke on its own alarm. */
  fromAlarm: boolean;
  /** Retries the platform has already made of that alarm. */
  retryCount: number;
}

export class MatchDurableObject extends DurableObject<CloudflareBindings> {
  private readonly db: DrizzleSqliteDODatabase;
  private wasmMatch: WasmMatch | null = null;
  /**
   * A second reading of the match, standing wherever a viewer last asked to
   * read it.
   *
   * One cursor serves every viewer. The position it holds is the true board,
   * which each answer is projected from for the viewer who asked, so two
   * people reading different moments never see each other's view and never
   * cost more than the boundaries between them. Where each viewer stands is
   * their socket's own, so a step is one from where they stand. It is built
   * the first time somebody asks to read the past and is not built at all for
   * a match nobody does.
   */
  private review: WasmMatchReview | null = null;
  /**
   * Each seat's log lines said so far, for the review they were read from: a
   * review rebuilt from the log starts them over.
   */
  private seatSummaries: SeatSummaries | null = null;
  /** Memo of the derived clock. `undefined` until a turn boundary is read. */
  private clock: MatchClockState | null | undefined = undefined;
  /**
   * The clock's running total over the action log.
   *
   * Built once from the log and carried forward action by action, so a match
   * that has been played for hours does not re-read its whole history on every
   * message.
   */
  private clockProgress: ClockProgress | undefined = undefined;
  /**
   * The publishes made so far, chained end to end.
   *
   * A durable object runs one turn of its own code at a time, so the chain is
   * all the ordering a publish needs: two of them cannot read the last
   * published turn, decide, and write over each other.
   */
  private publishing: Promise<void> = Promise.resolve();
  /** The build this host runs, which a page has to match to be answered. */
  private buildId = BUILD_ID;
  /** What each socket has left to send at all. */
  private readonly socketBudgets = new SocketBudgets(SOCKET_MESSAGE_RATE);
  /** What each seat's socket has left to send that is not a question. */
  private readonly seatOrders = new SocketBudgets(SEAT_ORDER_RATE);
  /** What each watcher's socket has left to send that is not a question. */
  private readonly watcherOrders = new SocketBudgets(WATCHER_ORDER_RATE);
  /** What each person has left to ask about the past, by their user id. */
  private readonly reviews = new NamedBudgets(REVIEW_RATE);
  /** What everybody watching has left to ask about the past, between them. */
  private readonly watchersSeeks = new TokenBucket(WATCHERS_SEEK_RATE, Date.now());
  /** What everybody watching has left to be told of the seats' logs, between them. */
  private readonly watchersSummaries = new TokenBucket(WATCHERS_SUMMARIES_RATE, Date.now());

  constructor(ctx: DurableObjectState, env: CloudflareBindings) {
    super(ctx, env);
    this.db = drizzle(ctx.storage);
    ctx.blockConcurrencyWhile(async () => {
      await migrate(this.db, migrations);
    });
    this.closeStaleSockets();
  }

  /**
   * A socket stays open while the object sleeps through a deploy, so one
   * accepted by another build wakes here: it is told to reload before it
   * hears anything in this build's shape.
   */
  private closeStaleSockets(): void {
    for (const ws of this.ctx.getWebSockets()) {
      if (this.isStale(ws)) closeStale(ws);
    }
  }

  private isStale(ws: WebSocket): boolean {
    return !isSameBuild(this.buildId, deserializeAttachment(ws).buildId);
  }

  async fetch(request: Request): Promise<Response> {
    if (request.headers.get("Upgrade") === "websocket") {
      // The worker has already limited this user's upgrades, before it
      // looked the match up, so a limit reached here cannot say whether a
      // match somebody may not watch exists.
      const session = await getRequestSession(request);
      if (!session) {
        return new Response("Unauthorized", { status: 401 });
      }

      const setup = this.readSetupEvent();
      if (!setup) {
        return new Response("Match not initialized", { status: 503 });
      }

      const response = await this.handleWebSocketUpgrade(request, session.user.id, setup);
      if (response.status !== 101) {
        // A refused upgrade costs the match nothing more.
        return response;
      }
      // Settle in the background because the event log is durable: an
      // unwritten result is retried, and a clock that ran out while the match
      // was asleep is enforced before anyone plays on.
      this.ctx.waitUntil(this.settle(setup, { fromAlarm: false, retryCount: 0 }));
      return response;
    }
    return new Response("Not found", { status: 404 });
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    if (this.isStale(ws)) {
      closeStale(ws);
      return;
    }
    const now = Date.now();
    const limits = { maxLength: MAX_MESSAGE_LENGTH, budgets: this.socketBudgets, now };
    if (!admitSocketMessage(ws, message, limits)) return;
    const { slotIndex, userId } = deserializeAttachment(ws);
    const orders = slotIndex === null ? this.watcherOrders : this.seatOrders;
    let command: unknown;
    try {
      const text = typeof message === "string" ? message : new TextDecoder().decode(message);
      command = JSON.parse(text);
    } catch {
      if (!orders.take(ws, now)) {
        closeSocket(ws, SOCKET_TOO_MANY_MESSAGES, "too many messages");
        return;
      }
      sendJson(ws, { type: "error", message: "invalid message" });
      return;
    }

    // A question about the match's past is not an order, so it is open to
    // somebody watching as well as to somebody playing. It is refused as the
    // question it was, never as a failed order: the page reads an untied
    // error as its own move refused, and undoes it.
    const question = parseReviewRequest(command);
    if (question) {
      if (messageLength(message) > MAX_QUESTION_LENGTH) {
        if (!orders.take(ws, now)) {
          closeSocket(ws, SOCKET_TOO_MANY_MESSAGES, "too many messages");
          return;
        }
        sendJson(ws, reviewRefusal(question, slotIndex, "failed", "question too long"));
        return;
      }
      // A person's own allowance is asked first, so a watcher who is refused
      // has spent none of what the others watching share.
      const shared =
        question.type === "reviewSummaries" ? this.watchersSummaries : this.watchersSeeks;
      if (!this.reviews.take(userId, now) || (slotIndex === null && !shared.take(now))) {
        sendJson(ws, reviewRefusal(question, slotIndex, "failed", "the match is busy"));
        return;
      }
    } else if (!orders.take(ws, now)) {
      closeSocket(ws, SOCKET_TOO_MANY_MESSAGES, "too many messages");
      return;
    }
    const game = this.loadGame();
    if (game === null) {
      sendJson(
        ws,
        question
          ? reviewRefusal(question, slotIndex, "refused")
          : { type: "error", message: "match not initialized" },
      );
      return;
    }
    if (question) {
      const reviewSetup = this.readSetupEvent();
      if (question.request === null) {
        sendJson(ws, reviewRefusal(question, slotIndex, "failed", "invalid review request"));
      } else if (!reviewSetup) {
        sendJson(ws, reviewRefusal(question, slotIndex, "refused"));
      } else {
        this.handleReviewRequest(ws, question.request, reviewSetup, game, slotIndex);
      }
      return;
    }

    if (slotIndex === null) {
      sendJson(ws, { type: "error", message: "spectators cannot submit actions" });
      return;
    }

    if (isTimeoutCommand(command)) {
      // The clock belongs to the host. A seat that wants out resigns instead.
      sendJson(ws, { type: "error", message: "only the server may time a seat out" });
      return;
    }

    const setup = this.readSetupEvent();
    if (!setup) {
      sendJson(ws, { type: "error", message: "match not initialized" });
      return;
    }

    try {
      // A seat cannot play on past its own deadline, however late the alarm
      // that should have removed it is.
      if (this.enforceClock(setup).includes(slotIndex)) {
        sendJson(ws, { type: "error", message: "your clock ran out" });
        await this.armAlarm(setup);
        return;
      }

      // The clock as the order found it, so it is sent on only if the order
      // moved it.
      const clockBefore = this.clockState(setup, game);
      // The engine validates the command it is given; the cast marks the edge
      // where a websocket message stops being untrusted text.
      const response = game.process_action(slotIndex, command as GameCommand);
      try {
        this.appendEvent({ kind: "action", payload: response.storedActionEvent });
      } catch (error) {
        this.restoreGameFromPersistedEvents();
        throw error;
      }
      this.broadcastActionResponse(response, setup, game);
      this.broadcastClock(setup, game, clockBefore);
      this.playPendingAiTurns(setup, game);
      // The badge that counts a player's waiting matches reads the global
      // database, and nothing here waits on that read, so the publish stays
      // off the path the acting player is timed on. A publish that fails is
      // made again by the next settle, so the error is reported and not thrown
      // into the websocket message context.
      this.ctx.waitUntil(
        this.publishTurnState(setup).catch((error: unknown) => {
          console.error("Failed to publish the match turn:", error);
        }),
      );
      await this.recordResultInBackground(setup);
      await this.armAlarm(setup);
    } catch (error) {
      const failure = normalizeCaughtError(error);
      sendJson(ws, { type: "error", message: failure.error.message });
    }
  }

  /** Time out a seat whose clock ran out, and retry an unwritten result. */
  async alarm(alarmInfo?: AlarmInvocationInfo): Promise<void> {
    const setup = this.readSetupEvent();
    if (!setup) {
      return;
    }
    await this.settle(setup, {
      fromAlarm: true,
      retryCount: alarmInfo?.retryCount ?? 0,
    });
  }

  async webSocketError(_ws: WebSocket, error: unknown): Promise<void> {
    console.error("WebSocket error in match DO:", error);
  }

  async initializeMatch(created: MatchSetup): Promise<MatchResult<MatchCreateResponse>> {
    try {
      const matchId = extractMatchId(created);

      if (this.hasPersistedEvents()) {
        return ok({ matchId, joinSlug: null });
      }

      // The match's secret is made here, where it is kept, rather than by
      // whoever asked for the match: every way a match starts ends in this
      // call, and none of them gets to choose, or learn, the luck it will have.
      const setup: MatchSetup = { ...created, rngSeed: newMatchRngSeed() };
      this.wasmMatch = new WasmMatch(setup);
      this.appendEvent({ kind: "setup", payload: setup });
      // A match whose first seat is the server's opens on that seat's turn.
      // Playing it now is what stops its clock running down to a timeout
      // while everyone waits for a board that was never going to change.
      this.playPendingAiTurns(setup, this.wasmMatch);
      // The opening turn is published as the match starts, and a publish that
      // fails is made again by the next settle rather than failing the start.
      this.ctx.waitUntil(
        this.publishTurnState(setup).catch((error: unknown) => {
          console.error("Failed to publish the opening match turn:", error);
        }),
      );
      await this.armAlarm(setup);

      return ok({ matchId, joinSlug: null });
    } catch (error) {
      return normalizeCaughtError(error);
    }
  }

  private async handleWebSocketUpgrade(
    request: Request,
    userId: string,
    setup: MatchSetup,
  ): Promise<Response> {
    const ownedSlots = ownedSlotIndices(setup, userId);
    // The same answer the match's page gives somebody who may not read it,
    // so a refusal does not say that the match exists.
    if (ownedSlots.length === 0 && !(await this.mayWatch(request, userId, setup))) {
      return new Response("match not found", { status: 404 });
    }

    // After a deploy every open tab is a page of another build, so it is
    // told before the match is loaded for it.
    const stale = staleUpgrade(this.buildId, request);
    if (stale !== null) return stale;

    // Refused rather than accepted and closed: a page whose socket opens
    // tries again a second later, and one refused waits longer each time.
    if (ownedSlots.length === 0 && this.watcherSocketCount(setup, userId) >= MAX_WATCHER_SOCKETS) {
      return new Response("The match has as many watchers as it can take", {
        status: 503,
        headers: { "Retry-After": "30" },
      });
    }

    const game = this.loadGame();
    if (game === null) {
      return new Response("Match not initialized", { status: 503 });
    }
    let playerSlotIndex: number | null = null;
    let gameState: MatchGameState | null = null;
    let spectatorNotice: Parameters<typeof initialMatchConnectionMessages>[3] = null;

    try {
      playerSlotIndex = this.resolveConnectionSlot(game, ownedSlots);
      if (playerSlotIndex !== null) {
        gameState = game.playerGameState(playerSlotIndex);
      } else if (game.showsWatchers()) {
        gameState = game.spectatorGameState().gameState;
      } else {
        // A match that shows a watcher nothing sends them the map alone, and
        // says why once, rather than with every action.
        spectatorNotice = { type: "spectatorNotice", fogActive: true };
      }
    } catch (error) {
      const failure = normalizeCaughtError(error);
      console.error("Failed to prepare match WebSocket upgrade:", {
        matchId: setup.matchId,
        ownedSlots,
        playerSlotIndex,
        error: failure.error,
        cause: error,
      });
      return new Response(failure.error.message, { status: failure.error.httpStatus });
    }

    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair) as [WebSocket, WebSocket];
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment({
      userId,
      slotIndex: playerSlotIndex,
      openedAt: Date.now(),
      reviewIndex: null,
      buildId: this.buildId,
    } satisfies WebSocketAttachment);
    for (const message of initialMatchConnectionMessages(
      setup,
      playerSlotIndex,
      gameState,
      spectatorNotice,
    )) {
      sendJson(server, message);
    }
    const clock = this.clockState(setup, game);
    if (clock) {
      sendJson(server, matchClockMessage(clock));
    }
    this.closeExcessSockets(
      userId,
      server,
      ownedSlots.length === 0 ? MAX_SOCKETS_PER_WATCHER : MAX_SOCKETS_PER_USER,
    );
    return new Response(null, { status: 101, webSocket: client });
  }

  /**
   * Close a person's oldest sockets on the match beyond `limit`, keeping
   * `newest`, the one they just opened.
   */
  private closeExcessSockets(
    userId: string,
    newest: WebSocket,
    limit: number = MAX_SOCKETS_PER_USER,
  ): void {
    const older = this.ctx
      .getWebSockets()
      .filter((ws) => ws !== newest)
      .map((ws) => ({ ws, attachment: deserializeAttachment(ws) }))
      .filter(({ attachment }) => attachment.userId === userId)
      .sort((a, b) => a.attachment.openedAt - b.attachment.openedAt);
    for (const { ws } of older.slice(0, Math.max(0, older.length - (limit - 1)))) {
      try {
        ws.close(MATCH_SOCKET_SUPERSEDED, "opened in too many places");
      } catch {
        // Already closed.
      }
    }
  }

  /**
   * How many sockets held by somebody with no seat in the match stay open
   * beside one more that `opener` opens. Their own oldest beyond what a
   * watcher keeps is closed as the new one opens, so it is not counted: a
   * watcher reloading a full match takes their own place back.
   */
  private watcherSocketCount(setup: MatchSetup, opener: string): number {
    const seated = new Set(setup.players.map((player) => player.userId));
    let others = 0;
    let own = 0;
    for (const ws of this.ctx.getWebSockets()) {
      const { userId } = deserializeAttachment(ws);
      if (seated.has(userId)) continue;
      if (userId === opener) own += 1;
      else others += 1;
    }
    return others + Math.min(own, MAX_SOCKETS_PER_WATCHER - 1);
  }

  /**
   * Whether somebody who holds no seat may watch, under the rule the match's
   * page is read by: an open match, the invite link's join slug, the match's
   * creator, or a moderator.
   */
  private async mayWatch(request: Request, userId: string, setup: MatchSetup): Promise<boolean> {
    const row = await drizzleD1(this.env.DB)
      .select({
        isPrivate: matches.isPrivate,
        joinSlug: matches.joinSlug,
        phase: matches.phase,
        pool: matches.pool,
        creatorUserId: matches.creatorUserId,
      })
      .from(matches)
      .where(eq(matches.id, setup.matchId))
      .get();
    if (!row) {
      return false;
    }
    const match = {
      ...row,
      pool: row.pool ?? null,
      joinSlug: row.joinSlug ?? null,
      participants: setup.players.map((player) => ({ userId: player.userId ?? null })),
    };
    const joinSlug = new URL(request.url).searchParams.get("join");
    if (canViewMatch(match, userId, joinSlug, null)) {
      return true;
    }
    // Only a moderator's grant is left, and it is read from the database
    // rather than from a session cookie that may have outlived the role.
    return matchViewAnyGrant(await resolveActor(request)) !== null;
  }

  private resolveConnectionSlot(game: WasmMatch, ownedSlots: number[]): number | null {
    const lowestOwnedSlot = ownedSlots[0] ?? null;
    if (lowestOwnedSlot === null) return null;
    const activePlayerSlot = game.playerGameState(lowestOwnedSlot).activePlayerSlot;
    return selectOwnedPerspectiveSlot(ownedSlots, activePlayerSlot, this.readActionEvents());
  }

  /**
   * Answer one viewer's question about the match's past.
   *
   * The board that comes back is projected for the seat that asked, and for
   * nobody when a fogged match is asked by somebody holding no seat: such a
   * match has no public board, and answering with a seat's own would hand a
   * watcher what that seat can see.
   */
  private handleReviewRequest(
    ws: WebSocket,
    request: ReviewRequest,
    setup: MatchSetup,
    game: WasmMatch,
    slotIndex: number | null,
  ): void {
    if (slotIndex === null && !game.showsWatchers()) {
      // Somebody holding no seat in a match that shows watchers nothing was
      // shown no board, so there is no earlier one to show them, nor anything
      // their log could say; nor who acted when. The review refuses them by
      // the same rule, outline, seek and log alike; this answers first, so
      // the match is not rebuilt to say so.
      sendJson(ws, reviewRefusal(request, null, "refused"));
      return;
    }
    const review = this.loadReview(setup);
    if (review === null) {
      sendJson(ws, reviewRefusal(request, slotIndex, "refused"));
      return;
    }

    try {
      if (!review.mayRead(slotIndex)) {
        sendJson(ws, reviewRefusal(request, slotIndex, "refused"));
        return;
      }
      if (request.type === "reviewOutline") {
        const outline = review.outline(slotIndex);
        sendJson(
          ws,
          outline
            ? { type: "reviewOutline", ...outline }
            : reviewRefusal(request, slotIndex, "refused"),
        );
        return;
      }
      if (request.type === "reviewSummaries") {
        sendJson(ws, this.reviewSummaries(review, request, slotIndex));
        return;
      }
      const latest = review.latestIndex();
      const index = request.index === null ? latest : Math.min(request.index, latest);
      const attachment = deserializeAttachment(ws);
      const from = attachment.reviewIndex ?? latest;
      const state = review.seek(from, index, slotIndex);
      if (state) {
        // Asked for the end, the viewer is back on the match as it stands,
        // wherever that end is when they next ask.
        ws.serializeAttachment({
          ...attachment,
          reviewIndex: request.index === null ? null : state.index,
        } satisfies WebSocketAttachment);
      }
      sendJson(
        ws,
        state ? reviewAnswer(state, request.seek) : reviewRefusal(request, slotIndex, "refused"),
      );
    } catch (error) {
      // A cursor that could not answer is a cursor that may have stopped
      // part-way through a rebuild. Drop it rather than answering the next
      // question from a position nothing put it in.
      this.dropReview();
      const failure = normalizeCaughtError(error);
      console.error("Failed to answer a match review request:", {
        matchId: setup.matchId,
        request,
        error: failure.error,
      });
      sendJson(ws, reviewRefusal(request, slotIndex, "failed", failure.error.message));
    }
  }

  /**
   * What the asking seat's log says of a run of actions, read from that
   * seat's own projection alone. `slotIndex` is the seat the connection was
   * given when it signed in; the request names none. Somebody holding no seat
   * is answered from the board an open match shows everyone, each unit's
   * owner left for the page to name; a fogged match shows them none, and they
   * are told nothing.
   */
  private reviewSummaries(
    review: WasmMatchReview,
    request: ReviewSummariesRequest,
    slotIndex: number | null,
  ): ReviewSummariesMessage {
    const { first, last } = request;
    if (this.seatSummaries?.review !== review) {
      this.seatSummaries = new SeatSummaries(review);
    }
    try {
      const said = this.seatSummaries.read(slotIndex, first, last);
      return said === null
        ? { type: "reviewSummaries", slotIndex, outcome: "withheld" }
        : { type: "reviewSummaries", slotIndex, outcome: "said", ...said };
    } catch (error) {
      // The run is replayed on a copy, so the review a viewer reads from is
      // untouched and stays. The page is told the run failed, which it does
      // not ask again, rather than an error it would take for its own move.
      console.error("Failed to say a seat's log lines:", { slotIndex, first, last, error });
      return { type: "reviewSummaries", slotIndex, outcome: "failed" };
    }
  }

  /**
   * Let the review cursor go, and the lines read from it, freeing what the
   * engine holds for it now rather than whenever it is collected.
   */
  private dropReview(): void {
    const review = this.review;
    this.review = null;
    this.seatSummaries = null;
    try {
      review?.free();
    } catch (error) {
      // Nothing reads it again, so a cursor the engine could not free is
      // left to be collected.
      console.error("Failed to free a match review:", error);
    }
  }

  private loadReview(setup: MatchSetup): WasmMatchReview | null {
    if (this.review !== null) {
      return this.review;
    }
    try {
      this.review = new WasmMatchReview(setup, this.readActionEvents());
      return this.review;
    } catch (error) {
      console.error("Failed to open the match for review:", error);
      return null;
    }
  }

  private readSetupEvent(): MatchSetup | null {
    const row = this.db.select().from(matchEventsTable).where(eq(matchEventsTable.seq, 1)).get();
    if (!row) {
      return null;
    }
    const event = parseMatchEvent(row);
    if (event?.kind !== "setup") {
      return null;
    }
    if (event.payload.rngSeed !== undefined) {
      return event.payload;
    }
    // A match started before matches had a secret drew its luck from one key
    // that every match shared, so anybody could work its next roll out. It is
    // given a secret of its own now, and keeps it. What it has already played
    // reads back the same, because every roll was recorded with its action;
    // only the rolls still to come change.
    const rngSeed = newMatchRngSeed();
    this.db
      .update(matchEventsTable)
      .set({ payload: { ...(row.payload as object), rngSeed } })
      .where(eq(matchEventsTable.seq, 1))
      .run();
    return { ...event.payload, rngSeed };
  }

  private loadGame(): WasmMatch | null {
    if (this.wasmMatch !== null) {
      return this.wasmMatch;
    }
    const setup = this.readSetupEvent();
    if (!setup) {
      return null;
    }
    try {
      const actionEvents = this.readActionEvents();
      this.wasmMatch = WasmMatch.reconstructFromEvents(setup, actionEvents);
      return this.wasmMatch;
    } catch (error) {
      console.error("Failed to read the match back from its log:", error);
      return null;
    }
  }

  private restoreGameFromPersistedEvents(): void {
    this.wasmMatch = null;
    this.clock = undefined;
    // The cursor may have taken an action the log did not keep. It is built
    // again from the log by the next viewer who asks to read the match.
    this.dropReview();
    // An append that failed may have left the running total ahead of the log.
    this.clockProgress = undefined;
    try {
      this.loadGame();
    } catch (error) {
      console.error("Failed to restore match state from its log:", error);
    }
  }

  /**
   * Send everyone connected what they are shown of one action: a seat its
   * own update, and somebody holding no seat the spectator state, which a
   * match that shows watchers nothing does not have.
   *
   * Each message is written out once, however many sockets it goes to.
   */
  private broadcastActionResponse(
    response: WasmActionResponse,
    setup: MatchSetup,
    game: WasmMatch,
  ): void {
    const activePlayerSlot = Object.values(response.playerMessagesBySlot)[0]?.activePlayerSlot;
    const spectatorText = response.spectatorMessage
      ? JSON.stringify(response.spectatorMessage)
      : null;
    const seatTexts = new Map<number, string | null>();
    const seatText = (slotIndex: number): string | null => {
      let text = seatTexts.get(slotIndex);
      if (text === undefined) {
        const message = response.playerMessagesBySlot[String(slotIndex)];
        text = message ? JSON.stringify(message) : null;
        seatTexts.set(slotIndex, text);
      }
      return text;
    };

    for (const target of this.ctx.getWebSockets()) {
      try {
        const attachment = deserializeAttachment(target);
        const { userId, slotIndex } = attachment;
        if (slotIndex === null) {
          if (spectatorText !== null) {
            target.send(spectatorText);
          }
          continue;
        }

        const ownedSlots = ownedSlotIndices(setup, userId);
        if (
          activePlayerSlot !== undefined &&
          ownedSlots.includes(activePlayerSlot) &&
          activePlayerSlot !== slotIndex
        ) {
          // The seat handed to opens on its live board, read from nowhere.
          target.serializeAttachment({
            ...attachment,
            slotIndex: activePlayerSlot,
            reviewIndex: null,
          } satisfies WebSocketAttachment);
          for (const message of initialMatchConnectionMessages(
            setup,
            activePlayerSlot,
            game.playerGameState(activePlayerSlot),
          )) {
            sendJson(target, message);
          }
          continue;
        }

        const text = seatText(slotIndex);
        if (text !== null) {
          target.send(text);
        }
      } catch {
        // Ignore closed connections.
      }
    }
  }

  /**
   * Bring the match up to date and set the next alarm.
   *
   * The alarm has one use at a time: a running match wakes on its clock, and a
   * finished one wakes to retry a result the global database has not taken
   * yet. Both are settled here so neither can overwrite the other's alarm.
   */
  private async settle(setup: MatchSetup, context: SettleContext): Promise<void> {
    let failed = false;

    try {
      this.enforceClock(setup);
    } catch (error) {
      failed = true;
      console.error("Failed to enforce the match clock:", error);
    }

    try {
      const game = this.loadGame();
      // A seat's turn that fails, or a log that does not read back (as after
      // a trap broke the wasm instance), is a failed settle, so it is tried
      // again on the backoff rather than every few seconds or never.
      if (game === null || !this.playPendingAiTurns(setup, game)) {
        failed = true;
      }
    } catch (error) {
      failed = true;
      console.error("Failed to play the server's seats:", error);
    }

    try {
      await this.recordResultIfFinished(setup);
    } catch (error) {
      failed = true;
      console.error("Failed to record match results:", error);
    }

    try {
      await this.publishTurnState(setup);
    } catch (error) {
      failed = true;
      console.error("Failed to publish the match turn:", error);
    }

    const failures = await this.recordSettleFailures(failed);

    try {
      await this.armAlarm(setup, failures);
    } catch (error) {
      // Scheduling is what failed, so this object has nothing left to retry
      // with: the platform's own alarm retry is holding the match's clock. It
      // gives up after `PLATFORM_ALARM_RETRIES`, and the next player to open
      // the match arms the alarm again on connect.
      console.error("Failed to set the next match alarm:", error);
      if (context.fromAlarm && context.retryCount + 1 < PLATFORM_ALARM_RETRIES) {
        throw error;
      }
    }
  }

  /** Count this settle, and report how many have failed in a row. */
  private async recordSettleFailures(failed: boolean): Promise<number> {
    const previous = (await this.ctx.storage.get<number>(SETTLE_FAILURES_KEY)) ?? 0;
    if (!failed) {
      if (previous !== 0) {
        await this.ctx.storage.delete(SETTLE_FAILURES_KEY);
      }
      return 0;
    }

    const failures = previous + 1;
    await this.ctx.storage.put(SETTLE_FAILURES_KEY, failures);
    return failures;
  }

  /**
   * Remove every seat whose clock ran out, and report which those were.
   *
   * More than one can be waiting when the match slept through several
   * deadlines, so this runs until a seat is left with time on it or the match
   * ends. The loop is bounded by the roster: a seat is removed each pass.
   */
  private enforceClock(setup: MatchSetup): number[] {
    const timedOut: number[] = [];
    const game = this.loadGame();
    if (game === null) {
      return timedOut;
    }

    for (let pass = 0; pass <= setup.players.length; pass += 1) {
      if (game.matchResults()) {
        return timedOut;
      }
      const clock = this.clockState(setup, game);
      if (clock === null || Date.now() < clock.deadlineAt) {
        return timedOut;
      }

      const response = game.process_action(clock.activeSlot, { type: "timeout" });
      try {
        this.appendEvent({ kind: "action", payload: response.storedActionEvent });
      } catch (error) {
        this.restoreGameFromPersistedEvents();
        throw error;
      }
      timedOut.push(clock.activeSlot);
      this.broadcastActionResponse(response, setup, game);
      this.broadcastClock(setup, game, clock);
    }

    return timedOut;
  }

  /**
   * Play every turn the server owes its own seats, and send them on.
   *
   * Each command an opponent gets accepted is written down and broadcast the
   * way a person's is, because it is the same command through the same
   * authority. A person watching sees the turn play out rather than finding
   * the board already changed.
   *
   * Returns false when a seat could not take its turn. That is not thrown,
   * because the person whose command started the turn had that command taken.
   */
  private playPendingAiTurns(setup: MatchSetup, game: WasmMatch): boolean {
    for (let turn = 0; turn < MAX_AI_TURNS_PER_WAKE; turn += 1) {
      const slot = game.pendingAiSlot();
      if (slot === undefined) {
        return true;
      }

      const clockBefore = this.clockState(setup, game);
      let actions;
      try {
        actions = game.runAiTurn(slot).actions;
      } catch (error) {
        // The seat could not take its turn. Leaving the match on that seat is
        // better than leaving it on a board nobody agreed to: the turn is
        // owed, the next wake asks for it again, and the seat's own clock is
        // what ends a match that never gets it.
        console.error("Failed to play a server-held seat:", {
          matchId: setup.matchId,
          slot,
          error,
        });
        // The turn stopped part-way, so the match object may hold commands the
        // log never took, or be unusable after a trap. Read it back from the
        // log. That cannot repair a broken wasm instance; then the rebuild
        // fails too and each settle retries on the backoff.
        this.restoreGameFromPersistedEvents();
        return false;
      }

      for (const action of actions) {
        try {
          this.appendEvent({ kind: "action", payload: action.storedActionEvent });
        } catch (error) {
          this.restoreGameFromPersistedEvents();
          throw error;
        }
        this.broadcastActionResponse(action, setup, game);
      }
      this.broadcastClock(setup, game, clockBefore);
    }

    return true;
  }

  /** Wake for the next deadline, for the next result retry, or to try again. */
  private async armAlarm(setup: MatchSetup, failures = 0): Promise<void> {
    let wakeAt: number | null;
    try {
      wakeAt = await this.nextWakeAt(setup, failures);
    } catch (error) {
      // A wake time that cannot be read is still a wake: the match is looked
      // at again rather than left asleep with a clock running on it.
      console.error("Failed to read the next match wake time:", error);
      wakeAt = Date.now() + retryDelayMs(failures + 1);
    }
    // Most actions leave the deadline where it was, so the alarm is read
    // before it is written and an unchanged one costs nothing.
    if ((await this.ctx.storage.getAlarm()) === wakeAt) {
      return;
    }
    if (wakeAt === null) {
      await this.ctx.storage.deleteAlarm();
      return;
    }
    await this.ctx.storage.setAlarm(wakeAt);
  }

  private async nextWakeAt(setup: MatchSetup, failures: number): Promise<number | null> {
    if (failures > 0) {
      return Date.now() + retryDelayMs(failures);
    }
    const game = this.loadGame();
    if (game === null) {
      // The match has its setup, so its log did not read back. The wake's
      // settle counts that as a failure and backs off.
      return Date.now() + retryDelayMs(1);
    }
    if (game.matchResults()) {
      const [recorded, matchmakerWakes, ratingWakes] = await Promise.all([
        this.ctx.storage.get<boolean>(RESULTS_RECORDED_KEY),
        this.ctx.storage.get<number>(MATCHMAKER_WAKE_KEY),
        this.ctx.storage.get<number>(RATINGS_WAKE_KEY),
      ]);
      const settled = recorded === true && (matchmakerWakes ?? 0) <= 0 && (ratingWakes ?? 0) <= 0;
      return settled ? null : Date.now() + RESULT_ALARM_DELAY_MS;
    }
    // A turn the server still owes is a turn nobody is going to ask for, so
    // the match asks itself rather than waiting on a person who may not be
    // in it any more.
    if (game.pendingAiSlot() !== undefined) {
      return Date.now() + AI_TURN_ALARM_DELAY_MS;
    }
    return this.clockState(setup, game)?.deadlineAt ?? null;
  }

  /**
   * The clock as the recorded actions leave it, or null when it cannot be read.
   *
   * The event log is all a match durably holds, so the clock is read back from
   * it rather than kept beside it. The answer only changes at a turn boundary,
   * which is what the memo below tracks.
   */
  private clockState(setup: MatchSetup, game: WasmMatch): MatchClockState | null {
    if (this.clock !== undefined) {
      return this.clock;
    }
    this.clock = this.computeClockState(setup, game);
    return this.clock;
  }

  private computeClockState(setup: MatchSetup, game: WasmMatch): MatchClockState | null {
    const progress = this.clockProgressState(setup);
    if (progress === undefined) {
      return null;
    }
    let activeSlot: number;
    try {
      // Any seat reports the same active player; slot zero always exists.
      activeSlot = game.playerGameState(0).activePlayerSlot;
    } catch (error) {
      console.error("Failed to read the active seat for the match clock:", error);
      return null;
    }
    return readClockProgress(progress, activeSlot);
  }

  /** The running total, replayed from the log the first time it is asked for. */
  private clockProgressState(setup: MatchSetup): ClockProgress | undefined {
    if (this.clockProgress !== undefined) {
      return this.clockProgress;
    }
    const startedAt = this.readMatchStartedAt();
    if (startedAt === null) {
      // The match has no setup event yet, so nothing is memoized: the first
      // turn opens when that event is written.
      return undefined;
    }
    const progress = startClockProgress(setup.clock, startedAt, setup.players.length);
    for (const action of this.readClockActions()) {
      advanceClockProgress(progress, action);
    }
    this.clockProgress = progress;
    return progress;
  }

  /**
   * Tell everyone watching how much time the seats have left: send every
   * connection the clock, unless it still reads as it did `before`.
   *
   * An order that leaves the turn open does not move the clock, and every
   * connection already has it, so it is not sent again. Sent anyway, it would
   * tell somebody watching a fogged match each time a seat acted, which is
   * what the match keeps from them.
   */
  private broadcastClock(setup: MatchSetup, game: WasmMatch, before: MatchClockState | null): void {
    const clock = this.clockState(setup, game);
    if (clock === null || (before !== null && isSameClock(before, clock))) {
      return;
    }
    sendToAll(this.ctx.getWebSockets(), JSON.stringify(matchClockMessage(clock)));
  }

  /** When the setup event was written, which is when the first turn opened. */
  private readMatchStartedAt(): number | null {
    const row = this.db.select().from(matchEventsTable).where(eq(matchEventsTable.seq, 1)).get();
    return row ? row.createdAt.getTime() : null;
  }

  private readClockActions(): ClockAction[] {
    const rows = this.db
      .select({ payload: matchEventsTable.payload, createdAt: matchEventsTable.createdAt })
      .from(matchEventsTable)
      .where(eq(matchEventsTable.kind, "action"))
      .orderBy(asc(matchEventsTable.seq))
      .all();

    return rows.flatMap((row) => {
      const action = clockActionFromPayload(row.payload, row.createdAt.getTime());
      return action === null ? [] : [action];
    });
  }

  /**
   * Tell the global database which seat this match is waiting on.
   *
   * The write is made only at a turn boundary: the turn is compared against
   * the last one published, and an action that leaves the same seat on the
   * move costs nothing. The published turn is recorded after the update lands,
   * so a publish that failed is made again by the next settle.
   */
  private async publishTurnState(setup: MatchSetup): Promise<void> {
    const publish = this.publishing.then(async () => {
      const game = this.loadGame();
      if (game === null) {
        return;
      }
      const turn = turnFromClock(this.clockState(setup, game), Boolean(game.matchResults()));
      const published = await this.ctx.storage.get<PublishedTurn>(TURN_PUBLISHED_KEY);
      const update = turnPublicationUpdate(turn, published);
      if (update === null) {
        return;
      }

      const db = drizzleD1(this.env.DB);
      const [row] = await db
        .update(matches)
        .set({
          activeSlotIndex: update.activeSlotIndex,
          turnDeadlineAt: update.turnDeadlineAt === null ? null : new Date(update.turnDeadlineAt),
        })
        .where(eq(matches.id, setup.matchId))
        // The name travels with the write because it is what a notification
        // has to say, and reading it here costs nothing over a second query.
        .returning({ name: matches.name });
      await this.ctx.storage.put(TURN_PUBLISHED_KEY, update);
      // Only now, with the count this announcement sends players to re-read
      // already written, so nobody can be told to look at a stale row.
      await this.announceTurnChange(setup, published ?? null, update, row?.name ?? "your match");
    });

    // A failed publish must not leave every publish after it refusing to run,
    // so the chain carries the ordering and the caller carries the error.
    this.publishing = publish.catch(() => {});
    await publish;
  }

  /**
   * Tell the players whose turn just started, or just ended, that it did.
   *
   * A player is reached through their own durable object rather than through
   * this one, because the player waiting on a match is by definition not
   * connected to it. The announcement is best effort: it is what saves a
   * player a wait, and the count it sends them to read is already written, so
   * one that does not arrive costs a refresh and never correctness.
   */
  private async announceTurnChange(
    setup: MatchSetup,
    previous: PublishedTurn | null,
    update: PublishedTurn,
    matchName: string,
  ): Promise<void> {
    const startedSlot = update.activeSlotIndex;
    const endedSlot = previous?.activeSlotIndex ?? null;
    const startedUserId = slotUserId(setup, startedSlot);
    const endedUserId = slotUserId(setup, endedSlot);

    const notifications: Promise<void>[] = [];
    if (startedUserId !== null) {
      notifications.push(
        getPlayerStubFrom(this.env.PLAYERS, startedUserId).notify({
          type: "turnStarted",
          matchId: setup.matchId,
          matchName,
          deadlineAt: update.turnDeadlineAt,
        }),
      );
    }
    // A hotseat match hands one player the seat they just left, and they are
    // told the turn started rather than told both things about themselves.
    if (endedUserId !== null && endedUserId !== startedUserId) {
      notifications.push(
        getPlayerStubFrom(this.env.PLAYERS, endedUserId).notify({
          type: "turnEnded",
          matchId: setup.matchId,
        }),
      );
    }

    const settled = await Promise.allSettled(notifications);
    for (const result of settled) {
      if (result.status === "rejected") {
        console.error("Failed to announce a turn change to a player:", result.reason);
      }
    }
  }

  /** Persist terminal results. Throws on failure so the alarm can retry. */
  private async recordResultIfFinished(setup: MatchSetup): Promise<void> {
    const game = this.loadGame();
    const results = game?.matchResults();
    if (!results) {
      return;
    }
    if ((await this.ctx.storage.get<boolean>(RESULTS_RECORDED_KEY)) === true) {
      await this.resumeRankedMatchmaking(setup, false);
      await this.wakeRatingWriter(setup, false);
      return;
    }

    const rows = matchResultRows(setup, results);
    if (rows.length > 0) {
      const db = drizzleD1(this.env.DB);
      const now = new Date();
      await uploadMatchReplay(this.env.CONTENT, setup, this.readActionEvents());
      await db.batch([
        db.insert(matchResults).values(rows).onConflictDoNothing(),
        db
          .update(matches)
          .set({
            phase: "completed",
            completedAt: now,
            updatedAt: now,
            // The match stops counting as one waiting on a player in the same
            // write that ends it. `publishTurnState` records that it has.
            activeSlotIndex: null,
            turnDeadlineAt: null,
          })
          .where(and(eq(matches.id, setup.matchId), isNull(matches.completedAt))),
      ]);
    }

    // A match with nothing to write is recorded too, so it stops being retried.
    await this.ctx.storage.put(RESULTS_RECORDED_KEY, true);

    // Announced once the match is durably over, and not before: the page
    // answers this by re-reading a record that has to already say the match
    // ended and by fetching an archive that has to already be stored. A write
    // that failed throws above this and is retried, so a retry announces the
    // end once rather than again. A socket that is not open to hear it loses
    // nothing, because the record is what the page reads when it comes back.
    this.broadcastMatchOver(results);
    await this.resumeRankedMatchmaking(setup, true);
    await this.wakeRatingWriter(setup, true);
  }

  /**
   * Wake the pool's rating writer so the result this match wrote is rated.
   *
   * The wake is counted and retried the way the matchmaker's is, for the same
   * reason: a refused wake must be sent again rather than lost. Nothing is
   * carried in it. The rating writer reads `match_results` for the work, so a
   * wake which never lands only delays the rating until the next match of the
   * pool ends.
   */
  private async wakeRatingWriter(setup: MatchSetup, first: boolean): Promise<void> {
    const { pool } = setup;
    if (pool == null) {
      return;
    }
    const wakesLeft = first
      ? MATCHMAKER_WAKE_ATTEMPTS
      : ((await this.ctx.storage.get<number>(RATINGS_WAKE_KEY)) ?? 0);
    if (wakesLeft <= 0) {
      return;
    }

    await this.ctx.storage.put(RATINGS_WAKE_KEY, wakesLeft - 1);
    this.ctx.waitUntil(
      getRatingsStub(this.env.RATINGS, pool)
        .kick(pool)
        .then(() => this.ctx.storage.delete(RATINGS_WAKE_KEY))
        .catch((error: unknown) => {
          console.error("Failed to wake the ranked rating writer:", error);
        }),
    );
  }

  /**
   * Wake the pool's matchmaker so the seats this match freed are paired again.
   *
   * The count of wakes left is written to storage before a wake is sent, and
   * it is deleted only when the matchmaker takes one. The match keeps its
   * alarm while wakes are left, so a refused wake is sent again instead of
   * being lost with the recorded result. The kick is safe to repeat.
   */
  private async resumeRankedMatchmaking(setup: MatchSetup, first: boolean): Promise<void> {
    const { pool, season } = setup;
    if (pool == null || season == null) {
      return;
    }
    const wakesLeft = first
      ? MATCHMAKER_WAKE_ATTEMPTS
      : ((await this.ctx.storage.get<number>(MATCHMAKER_WAKE_KEY)) ?? 0);
    if (wakesLeft <= 0) {
      return;
    }

    await this.ctx.storage.put(MATCHMAKER_WAKE_KEY, wakesLeft - 1);
    this.ctx.waitUntil(
      getMatchmakerStub(this.env.MATCHMAKERS, season, pool)
        .kick(pool, season)
        .then(() => this.ctx.storage.delete(MATCHMAKER_WAKE_KEY))
        .catch((error: unknown) => {
          console.error("Failed to resume ranked matchmaking:", error);
        }),
    );
  }

  /** Tell every open socket the match is over and how it ended. */
  private broadcastMatchOver(results: MatchResults): void {
    sendToAll(this.ctx.getWebSockets(), JSON.stringify({ type: "matchOver", results }));
  }

  /** Persist a result without reporting database errors to the player. */
  private async recordResultInBackground(setup: MatchSetup): Promise<void> {
    try {
      await this.recordResultIfFinished(setup);
    } catch (error) {
      console.error("Failed to record match results:", error);
    }
  }

  private hasPersistedEvents(): boolean {
    const result = this.db.select({ value: count() }).from(matchEventsTable).get();
    return (result?.value ?? 0) > 0;
  }

  private appendEvent(event: MatchEvent): void {
    const createdAt = new Date();
    this.db
      .insert(matchEventsTable)
      .values({
        kind: event.kind,
        payload: event.payload,
        createdAt,
      })
      .run();

    // A viewer reading an earlier turn stays where they are reading; only the
    // end of their cursor's log moves. A cursor that cannot take the action is
    // dropped and built again by the next viewer, because a cursor that has
    // missed an action would answer for a match that never happened.
    if (event.kind === "action" && this.review !== null) {
      try {
        this.review.append(event.payload);
      } catch (error) {
        console.error("Failed to record an action for review:", error);
        this.dropReview();
      }
    }

    // A seat can lose its turn to an action that does not say so, by routing
    // itself, so any recorded event can move the clock and the memo is dropped
    // for all of them. The running total behind it takes the new action rather
    // than being dropped, which is what keeps the log off the hot path.
    this.clock = undefined;
    if (event.kind === "action" && this.clockProgress) {
      const action = clockActionFromPayload(event.payload, createdAt.getTime());
      if (action === null) {
        this.clockProgress = undefined;
      } else {
        advanceClockProgress(this.clockProgress, action);
      }
    }
  }

  private readActionEvents(): StoredActionEvent[] {
    const rows = this.db.select().from(matchEventsTable).orderBy(asc(matchEventsTable.seq)).all();

    return rows
      .map(parseMatchEvent)
      .filter(
        (event): event is { kind: "action"; payload: StoredActionEvent } =>
          event?.kind === "action",
      )
      .map((event) => event.payload);
  }
}

function extractMatchId(setup: unknown): string {
  if (
    typeof setup === "object" &&
    setup !== null &&
    "matchId" in setup &&
    typeof setup.matchId === "string" &&
    setup.matchId.length > 0
  ) {
    return setup.matchId;
  }

  return "unknown";
}

/** Who holds a seat, or null for no seat and for one nobody holds. */
function slotUserId(setup: MatchSetup, slotIndex: number | null): string | null {
  if (slotIndex === null) {
    return null;
  }
  return setup.players[slotIndex]?.userId ?? null;
}

function deserializeAttachment(ws: WebSocket): WebSocketAttachment {
  const value = ws.deserializeAttachment() as Partial<WebSocketAttachment> | null;
  return {
    userId: typeof value?.userId === "string" ? value.userId : "unknown",
    slotIndex: typeof value?.slotIndex === "number" ? value.slotIndex : null,
    openedAt: typeof value?.openedAt === "number" ? value.openedAt : 0,
    reviewIndex: typeof value?.reviewIndex === "number" ? value.reviewIndex : null,
    buildId: typeof value?.buildId === "string" ? value.buildId : null,
  };
}

function isTimeoutCommand(command: unknown): boolean {
  return (
    typeof command === "object" &&
    command !== null &&
    "type" in command &&
    command.type === "timeout"
  );
}

function sendJson(ws: WebSocket, message: unknown): void {
  ws.send(JSON.stringify(message));
}

/** Send every socket the same text, skipping one that has closed. */
function sendToAll(targets: Iterable<WebSocket>, text: string): void {
  for (const target of targets) {
    try {
      target.send(text);
    } catch {
      // Ignore closed connections.
    }
  }
}
