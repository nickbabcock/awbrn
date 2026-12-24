import { DurableObject } from "cloudflare:workers";
import { drizzle, DrizzleSqliteDODatabase } from "drizzle-orm/durable-sqlite";
import { drizzle as drizzleD1 } from "drizzle-orm/d1";
import { migrate } from "drizzle-orm/durable-sqlite/migrator";
import { and, asc, count, eq, inArray, isNull } from "drizzle-orm";
import { WasmMatch, WasmMatchReview } from "#/wasm/awbrn_server.js";
import type { MatchResults, StoredActionEvent } from "#/wasm/awbrn_server.js";
import {
  initialMatchConnectionMessages,
  MATCH_SOCKET_CRASHED,
  MATCH_SOCKET_SUPERSEDED,
  MATCH_SOCKET_VOIDED,
  matchClockMessage,
  normalizeCaughtError,
  ok,
  parseReviewRequest,
  reviewAnswer,
  reviewRefusal,
  type MatchGameState,
  type MatchResult,
  type PlayerCommand,
  type WasmActionResponse,
} from "./match_protocol";
import { matchSetupSchema } from "./schemas";
import type { MatchCreateResponse, MatchSetup, UnseededMatchSetup } from "./schemas";
import type {
  ReviewRequest,
  ReviewSummariesMessage,
  ReviewSummariesRequest,
} from "./match_protocol";
import { SeatSummaries } from "./seat_summaries.ts";
import migrations from "../../drizzle/match/migrations";
import { matchEventsTable } from "#/db/match.ts";
import { insertRuns } from "#/db/bind_limit.ts";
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
import { logFailure } from "#/server_log.ts";
import { matchDurableObjectName } from "./match_service.ts";
import {
  admitSocketMessage,
  closeSocket,
  NamedBudgets,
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
 * The most sockets one person keeps open on one match: enough for a few tabs.
 * Every socket is answered on each broadcast and hibernates with the match,
 * so a person who keeps opening more has their oldest closed.
 */
const MAX_SOCKETS_PER_USER = 4;

/** Fewer for a watcher, so it takes more accounts to fill a match's room for them. */
const MAX_SOCKETS_PER_WATCHER = 2;

/**
 * The most sockets a match keeps for everyone watching, since each of them is
 * sent every action. A seat is always let in.
 */
const MAX_WATCHER_SOCKETS = 100;

/** In characters. An order or a question about the past is well under 1,024. */
const MAX_MESSAGE_LENGTH = 16 * 1024;

/**
 * Real orders nest 3 deep. The engine decodes unknown fields recursively, and
 * about a thousand levels overflow its stack, which breaks every match in the isolate.
 */
const MAX_MESSAGE_DEPTH = 32;

/**
 * What one socket may send, counted before a message is read. Well over what
 * the page sends (`SEEK_GAP_MS`), so a socket that sends more is closed.
 */
const SOCKET_MESSAGE_RATE: MessageRate = { burst: 80, perSecond: 40 };

/**
 * The questions about the past one person may ask, across all their sockets.
 * Past it a question is refused as failed, and the socket stays open.
 */
const REVIEW_RATE: MessageRate = { burst: 60, perSecond: 30 };

/**
 * The moments of the past, and outlines, everyone watching may ask for between
 * them. A moment can replay a few dozen actions, and the match answers one
 * message at a time, so without a shared budget a crowd would hold up the
 * players' orders. Three watchers dragging at once fit within it.
 */
const WATCHERS_SEEK_RATE: MessageRate = { burst: 90, perSecond: 30 };

/** The same for runs of a seat's log, each of which can replay a few hundred actions. */
const WATCHERS_SUMMARIES_RATE: MessageRate = { burst: 12, perSecond: 6 };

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

const AI_TURN_ATTEMPTS_KEY = "aiTurnAttempts";

/**
 * Attempts at one owed turn before the easiest profile plays it. That one fits
 * in a wake when the seat's own profile needs more time than one allows.
 */
const AI_TURN_FULL_ATTEMPTS = 3;

/** One seat's turn. A seat has one turn a day. */
interface SeatTurn {
  slot: number;
  day: number;
}

/**
 * Counted before each attempt, because the platform can end a wake that
 * computes for too long, and nothing after that runs.
 */
interface TurnAttempts extends SeatTurn {
  attempts: number;
  /** A time rather than a delay, so nothing else in the match puts it off. */
  retryAt: number;
}

/** Stored so a voided match stays stopped after the object is evicted. */
const VOIDED_KEY = "voided";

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

export class MatchDurableObject extends DurableObject<Env> {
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
  private readonly socketBudgets = new SocketBudgets(SOCKET_MESSAGE_RATE);
  /** By user id. */
  private readonly reviews = new NamedBudgets(REVIEW_RATE);
  private readonly watchersSeeks = new TokenBucket(WATCHERS_SEEK_RATE, Date.now());
  private readonly watchersSummaries = new TokenBucket(WATCHERS_SUMMARIES_RATE, Date.now());
  private voided = false;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.db = drizzle(ctx.storage);
    ctx.blockConcurrencyWhile(async () => {
      await migrate(this.db, migrations);
      this.voided = (await ctx.storage.get<boolean>(VOIDED_KEY)) === true;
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
      if (response.status !== 101 || this.wasmMatch === null) {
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
    let command: unknown;
    try {
      const text = typeof message === "string" ? message : new TextDecoder().decode(message);
      command = JSON.parse(text);
      if (nestsDeeperThan(command, MAX_MESSAGE_DEPTH)) {
        throw new Error("the message is nested too deeply");
      }
    } catch {
      sendJson(ws, { type: "error", message: "invalid message" });
      return;
    }

    // A question about the match's past is not an order, so it is open to
    // somebody watching as well as to somebody playing. It is refused as the
    // question it was, never as a failed order: the page reads an untied
    // error as its own move refused, and undoes it.
    const question = parseReviewRequest(command);
    if (question) {
      // A person's own budget goes first, so one refused by it spends none of
      // what the others watching share.
      const shared =
        question.type === "reviewSummaries" ? this.watchersSummaries : this.watchersSeeks;
      if (!this.reviews.take(userId, now) || (slotIndex === null && !shared.take(now))) {
        sendJson(ws, reviewRefusal(question, slotIndex, "failed", "the match is busy"));
        return;
      }
    }
    const game = this.loadGame();
    if (game === null) {
      if (this.hasPersistedEvents()) {
        this.closePages();
        return;
      }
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
      const response = game.process_action(slotIndex, command as PlayerCommand);
      try {
        this.appendEvent({ kind: "action", payload: response.storedActionEvent });
      } catch (error) {
        this.restoreGameFromPersistedEvents();
        throw error;
      }
      this.broadcastActionResponse(response, setup, game);
      this.broadcastClock(setup, game, clockBefore);
      // The badge that counts a player's waiting matches reads the global
      // database, and nothing here waits on that read, so the publish stays
      // off the path the acting player is timed on. A publish that fails is
      // made again by the next settle, so the error is reported and not thrown
      // into the websocket message context.
      this.ctx.waitUntil(
        this.publishTurnState(setup).catch((error: unknown) => {
          logFailure("match.turn_publish_failed", { matchId: setup.matchId }, error);
        }),
      );
      await this.recordResultInBackground(setup);
      await this.armAlarm(setup);
    } catch (error) {
      if (this.stopAfterCrash(setup, error)) return;
      // A refused command's message is the one the engine writes for the
      // seat: the kind of refusal, never the reason AWVM gave, which reads the
      // authority's whole position, fog and all.
      const failure = normalizeCaughtError(error);
      sendJson(ws, { type: "error", message: failure.error.message });
    }
  }

  /** Time out a seat whose clock ran out, play an owed turn, and retry an unwritten result. */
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
    logFailure("match.socket_failed", this.logIdentity(), error);
  }

  /** The match for a log line, where its setup is not at hand. */
  private logIdentity(): { matchId: string } | { object: string } {
    const name = this.ctx.id.name;
    const prefix = matchDurableObjectName("");
    if (name?.startsWith(prefix)) return { matchId: name.slice(prefix.length) };
    return { object: name ?? this.ctx.id.toString() };
  }

  async initializeMatch(created: UnseededMatchSetup): Promise<MatchResult<MatchCreateResponse>> {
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
      // The opening turn is published as the match starts, and a publish that
      // fails is made again by the next settle rather than failing the start.
      this.ctx.waitUntil(
        this.publishTurnState(setup).catch((error: unknown) => {
          logFailure("match.turn_publish_failed", { matchId, opening: true }, error);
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
      return this.closedUpgrade();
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
      if (this.stopAfterCrash(setup, error)) return this.closedUpgrade();
      const failure = normalizeCaughtError(error);
      logFailure(
        "match.socket_open_failed",
        { matchId: setup.matchId, slot: playerSlotIndex },
        error,
      );
      // The page is told the failure's code. Its message can be the engine's
      // text about a replay of the log, read off the authority's position.
      return new Response(failure.error.code, { status: failure.error.httpStatus });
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
   * How many watchers' sockets stay open beside one more that `opener` opens.
   * Those of their own it would replace are not counted, so a watcher reloading
   * a full match takes their own place back.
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
      logFailure(
        "match.review_failed",
        { matchId: setup.matchId, slot: slotIndex, step: request.type },
        error,
      );
      // The page is told the failure's code. Its message is the engine's own
      // text about the authority's position, which holds what fog hides.
      sendJson(ws, reviewRefusal(request, slotIndex, "failed", failure.error.code));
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
      logFailure(
        "match.review_failed",
        { ...this.logIdentity(), slot: slotIndex, step: request.type, first, last },
        error,
      );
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
      logFailure("match.review_failed", { ...this.logIdentity(), step: "free" }, error);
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
      logFailure("match.review_failed", { matchId: setup.matchId, step: "open" }, error);
      return null;
    }
  }

  private readSetupEvent(): MatchSetup | null {
    const row = this.db.select().from(matchEventsTable).where(eq(matchEventsTable.seq, 1)).get();
    if (!row) {
      return null;
    }
    const event = parseMatchEvent(row);
    return event?.kind === "setup" ? event.payload : null;
  }

  private loadGame(): WasmMatch | null {
    if (this.wasmMatch !== null) {
      return this.wasmMatch;
    }
    if (this.voided) {
      return null;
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
      logFailure("match.log_read_failed", { matchId: setup.matchId }, error);
      return null;
    }
  }

  /**
   * If `error` is an engine crash, log it, tell the match's pages, and read the
   * match back from its log for whoever tries again.
   */
  private stopAfterCrash(setup: MatchSetup, error: unknown): boolean {
    if (!isEngineCrash(error)) {
      return false;
    }
    logFailure("match.engine_crashed", { matchId: setup.matchId }, error);
    this.restoreGameFromPersistedEvents();
    this.closePages();
    return true;
  }

  /** Close sockets, by default all the match has, with the code its pages explain. */
  private closePages(sockets = this.ctx.getWebSockets()): void {
    for (const ws of sockets) {
      if (this.voided) closeSocket(ws, MATCH_SOCKET_VOIDED, "a moderator voided this match");
      else closeSocket(ws, MATCH_SOCKET_CRASHED, "the game engine stopped");
    }
  }

  /** A refused upgrade could not carry the close code, so this one opens and closes. */
  private closedUpgrade(): Response {
    const { 0: client, 1: server } = new WebSocketPair();
    server.accept();
    this.closePages([server]);
    return new Response(null, { status: 101, webSocket: client });
  }

  /**
   * Stop a match a moderator voided and archive what was played. It never uses
   * the engine, so it works on a match that cannot be loaded, and is safe to repeat.
   */
  async stopVoided(): Promise<void> {
    this.voided = true;
    await this.ctx.storage.put(VOIDED_KEY, true);
    this.wasmMatch = null;
    this.dropReview();
    await this.ctx.storage.deleteAlarm();
    this.closePages();
    // Let a turn being published land before the void writes the match's row.
    await this.publishing;
    const setup = this.readSetupEvent();
    if (setup) {
      try {
        await uploadMatchReplay(this.env.CONTENT, setup, this.readActionEvents());
      } catch (error) {
        // The void stands without its archive.
        logFailure("match.void_archive_failed", { matchId: setup.matchId }, error);
      }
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
      logFailure("match.log_read_failed", this.logIdentity(), error);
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
    if (this.voided) {
      return;
    }
    let failed = false;

    try {
      this.enforceClock(setup);
    } catch (error) {
      failed = true;
      logFailure("match.clock_failed", { matchId: setup.matchId }, error);
    }

    let isTurnOwed = false;
    try {
      // Only the alarm plays an owed turn, so each turn has a wake, and what
      // the platform lets a wake compute, to itself.
      if (context.fromAlarm && !(await this.attemptAiTurn(setup))) {
        failed = true;
      }
      const game = this.loadGame();
      if (game === null) {
        failed = true;
      }
      isTurnOwed = game?.pendingAiSlot() !== undefined;
    } catch (error) {
      failed = true;
      // A seat's own failed turn is caught and logged where it is played; this
      // is the work around the turns.
      logFailure("match.server_seats_failed", { matchId: setup.matchId }, error);
    }

    try {
      await this.recordResultIfFinished(setup);
    } catch (error) {
      failed = true;
      logFailure("match.result_record_failed", { matchId: setup.matchId }, error);
    }

    if (isTurnOwed) {
      // The next turn's wake starts once this one returns, so do not hold it up.
      // A publish that fails here is made good when a person's turn comes.
      this.ctx.waitUntil(
        this.publishTurnState(setup).catch((error: unknown) => {
          logFailure("match.turn_publish_failed", { matchId: setup.matchId }, error);
        }),
      );
    } else {
      try {
        await this.publishTurnState(setup);
      } catch (error) {
        failed = true;
        logFailure("match.turn_publish_failed", { matchId: setup.matchId }, error);
      }
    }

    const failures = await this.recordSettleFailures(failed);

    try {
      await this.armAlarm(setup, failures);
    } catch (error) {
      // Scheduling is what failed, so this object has nothing left to retry
      // with: the platform's own alarm retry is holding the match's clock. It
      // gives up after `PLATFORM_ALARM_RETRIES`, and the next player to open
      // the match arms the alarm again on connect.
      logFailure(
        "match.alarm_failed",
        { matchId: setup.matchId, retryCount: context.retryCount },
        error,
      );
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

      const response = game.timeOut(clock.activeSlot);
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

  private async turnAttempts(turn: SeatTurn): Promise<TurnAttempts | null> {
    const stored = await this.ctx.storage.get<TurnAttempts>(AI_TURN_ATTEMPTS_KEY);
    return stored?.slot === turn.slot && stored.day === turn.day ? stored : null;
  }

  /**
   * Make one attempt at the turn the server owes, if it owes one. Returns
   * false when the turn is still owed.
   *
   * The count and the next wake are written first, so the turn is tried again
   * even if the platform ends this wake part-way.
   */
  private async attemptAiTurn(setup: MatchSetup): Promise<boolean> {
    const turn = owedTurn(this.loadGame());
    if (turn === null) {
      return true;
    }
    // As `enforceClock` just read it. One already past could not be enforced,
    // so waking at it would loop.
    const deadlineAt = this.clock?.deadlineAt ?? 0;
    const attempts = ((await this.turnAttempts(turn))?.attempts ?? 0) + 1;
    const now = Date.now();
    const backoffAt = now + retryDelayMs(attempts);
    const retryAt = deadlineAt > now ? Math.min(backoffAt, deadlineAt) : backoffAt;
    await this.ctx.storage.put(AI_TURN_ATTEMPTS_KEY, {
      ...turn,
      attempts,
      retryAt,
    } satisfies TurnAttempts);
    await this.ctx.storage.setAlarm(retryAt);
    // A wake that is ended loses what it had not flushed.
    await this.ctx.storage.sync();

    if (!(await this.playOwedTurn(setup, turn, attempts > AI_TURN_FULL_ATTEMPTS))) {
      return false;
    }
    await this.ctx.storage.delete(AI_TURN_ATTEMPTS_KEY);
    return true;
  }

  /**
   * Play the turn the server owes one of its own seats, and send it on.
   * `isEased` has the easiest profile play it. Returns false when the seat
   * could not take its turn.
   */
  private async playOwedTurn(
    setup: MatchSetup,
    turn: SeatTurn,
    isEased: boolean,
  ): Promise<boolean> {
    const { slot } = turn;
    // Loaded again, because the match may have been voided while the attempt
    // was written.
    const game = this.loadGame();
    if (game === null) {
      return false;
    }
    if (game.pendingAiSlot() !== slot) {
      return true;
    }
    const clockBefore = this.clockState(setup, game);
    let actions: WasmActionResponse[];
    try {
      if (isEased) {
        logFailure(
          "match.ai_turn_eased",
          { matchId: setup.matchId, slot },
          "the seat's own profile did not finish its turn, so the easiest one plays it",
        );
      }
      actions = (isEased ? game.runEasyAiTurn(slot) : game.runAiTurn(slot)).actions;
    } catch (error) {
      // The turn stays owed. The seat's own clock ends a match that never
      // gets it.
      logFailure("match.ai_turn_failed", { matchId: setup.matchId, slot }, error);
      // The turn stopped part-way, so the match object may hold commands the
      // log never took, or be unusable after a crash. Read it back from the log.
      this.restoreGameFromPersistedEvents();
      return false;
    }

    // `Date` stands still while code runs, so wait on a timer to stamp the turn
    // with when it ended. No other event may run meanwhile, because the match
    // already holds commands that the log does not.
    const failure = await this.ctx.blockConcurrencyWhile(async () => {
      try {
        await scheduler.wait(0);
        const at = new Date();
        // The whole turn or none of it, and before any of it is sent.
        this.ctx.storage.transactionSync(() => {
          for (const action of actions) {
            this.appendEvent({ kind: "action", payload: action.storedActionEvent }, at);
          }
        });
        for (const action of actions) {
          this.broadcastActionResponse(action, setup, game);
        }
        this.broadcastClock(setup, game, clockBefore);
        return null;
      } catch (error) {
        // Thrown out of here, it would reset the object.
        this.restoreGameFromPersistedEvents();
        return { error };
      }
    });
    if (failure !== null) {
      throw failure.error;
    }

    // Counted as a failure, or it would be asked for again at once, forever.
    if (game.pendingAiSlot() === slot) {
      logFailure(
        "match.ai_turn_failed",
        { matchId: setup.matchId, slot },
        "the seat ended its turn still on the move",
      );
      return false;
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
      logFailure("match.wake_time_failed", { matchId: setup.matchId }, error);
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
    const game = this.loadGame();
    // Nobody else asks for an owed turn, and other failures do not put it off.
    const turn = owedTurn(game);
    if (turn !== null) {
      return (await this.turnAttempts(turn))?.retryAt ?? Date.now();
    }
    if (failures > 0) {
      return Date.now() + retryDelayMs(failures);
    }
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
      logFailure("match.clock_read_failed", { matchId: setup.matchId }, error);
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
        // A match that ended or was voided is not put back on a turn. The
        // opening turn is published before the row turns active.
        .where(and(eq(matches.id, setup.matchId), inArray(matches.phase, ["starting", "active"])))
        // The name travels with the write because it is what a notification
        // has to say, and reading it here costs nothing over a second query.
        .returning({ name: matches.name });
      if (row === undefined && update.activeSlotIndex !== null) {
        return;
      }
      await this.ctx.storage.put(TURN_PUBLISHED_KEY, update);
      // Voided while the write was out.
      if (this.voided) {
        return;
      }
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
    const recipients: string[] = [];
    if (startedUserId !== null) {
      recipients.push(startedUserId);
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
      recipients.push(endedUserId);
      notifications.push(
        getPlayerStubFrom(this.env.PLAYERS, endedUserId).notify({
          type: "turnEnded",
          matchId: setup.matchId,
        }),
      );
    }

    const settled = await Promise.allSettled(notifications);
    for (const [index, result] of settled.entries()) {
      if (result.status === "rejected") {
        logFailure(
          "match.turn_announce_failed",
          { matchId: setup.matchId, userId: recipients[index] },
          result.reason,
        );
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
        ...insertRuns(rows).map((run) => db.insert(matchResults).values(run).onConflictDoNothing()),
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
          logFailure("match.ratings_wake_failed", { matchId: setup.matchId, pool }, error);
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
    const { pool } = setup;
    if (pool == null) {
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
      getMatchmakerStub(this.env.MATCHMAKERS, pool)
        .kick(pool)
        .then(() => this.ctx.storage.delete(MATCHMAKER_WAKE_KEY))
        .catch((error: unknown) => {
          logFailure("match.matchmaker_wake_failed", { matchId: setup.matchId, pool }, error);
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
      logFailure("match.result_record_failed", { matchId: setup.matchId }, error);
    }
  }

  private hasPersistedEvents(): boolean {
    const result = this.db.select({ value: count() }).from(matchEventsTable).get();
    return (result?.value ?? 0) > 0;
  }

  private appendEvent(event: MatchEvent, createdAt = new Date()): void {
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
        logFailure("match.review_failed", { ...this.logIdentity(), step: "append" }, error);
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

/** The turn the server owes one of its own seats. */
function owedTurn(game: WasmMatch | null): SeatTurn | null {
  const slot = game?.pendingAiSlot();
  return game === null || slot === undefined ? null : { slot, day: game.playerGameState(slot).day };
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

/** `{}` and `[]` count as one level. */
function nestsDeeperThan(value: unknown, limit: number): boolean {
  if (typeof value !== "object" || value === null) return false;
  return limit === 0 || Object.values(value).some((child) => nestsDeeperThan(child, limit - 1));
}

/**
 * A trap, or a call on a match object that an earlier trap left borrowed, which
 * the engine's bindings refuse as "recursive use".
 */
function isEngineCrash(error: unknown): boolean {
  return (
    error instanceof WebAssembly.RuntimeError ||
    (error instanceof Error && /call stack|recursive use/i.test(error.message))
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
