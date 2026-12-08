import { DurableObject } from "cloudflare:workers";
import { drizzle, DrizzleSqliteDODatabase } from "drizzle-orm/durable-sqlite";
import { migrate } from "drizzle-orm/durable-sqlite/migrator";
import { asc, desc, eq, inArray, notInArray, sql } from "drizzle-orm";
import migrations from "../../drizzle/player/migrations";
import { pendingTurnsTable, pushSubscriptionsTable } from "#/db/player.ts";
import { getRequestSession } from "#/auth/auth.server.ts";
import { requireRateLimit } from "#/rate_limit.ts";
import { BUILD_ID, closeStale, isSameBuild, staleUpgrade } from "#/build_id.ts";
import {
  admitSocketMessage,
  closeSocket,
  SocketBudgets,
  type MessageRate,
} from "#/sockets/socket_limits.ts";
import {
  checkVapidKeys,
  readVapidKeys,
  sendWebPush,
  type PushSubscription,
  type VapidEnvironment,
  type VapidKeys,
} from "./web_push.ts";
import {
  buildTurnDigest,
  parsePlayerClientMessage,
  PLAYER_SOCKET_SUPERSEDED,
  type PlayerNotification,
  type PlayerSocketMessage,
} from "./player_protocol.ts";

interface PlayerSocketAttachment {
  /** Whether the tab holding this socket is the one the player is looking at. */
  visible: boolean;
  /** The build that accepted the socket, or `null` for one from before builds were kept. */
  buildId: string | null;
  /** When the socket was opened, so the oldest can be told apart. */
  openedAt: number;
}

const IDENTITY_KEY = "identity";
const PUSH_FAILURES_KEY = "pushFailures";

/**
 * How long turns are collected before a notification is sent.
 *
 * Several of a player's matches often move within moments of each other, and
 * one notification naming them all is worth more than three that interrupt in
 * a row. Nothing here is real time, so the wait costs the player nothing.
 */
const PUSH_DIGEST_DELAY_MS = 10_000;

/**
 * How many browsers one player's notifications go to.
 *
 * A player reads on a handful of devices, and every row here is a request on
 * every notification, so the oldest gives way to a new one past this.
 */
export const MAX_PUSH_SUBSCRIPTIONS = 10;

/** How many refusals in a row cost a subscription its place. */
const MAX_PUSH_FAILURES = 5;

const PUSH_RETRY_BASE_MS = 60_000;
const MAX_PUSH_RETRY_MS = 60 * 60_000;

/**
 * The most sockets a player keeps open: one for each tab, and far more tabs
 * than anybody reads at once. A tab that is closed without saying so leaves
 * its socket open until the platform notices, so a player who opens another
 * past this has one closed rather than being refused the new one: the oldest
 * of those out of view, and only then the oldest in view.
 */
const MAX_SOCKETS = 16;

/** The longest message read, in characters. A tab only ever says whether it is in view. */
const MAX_MESSAGE_LENGTH = 1024;

/**
 * What one socket may send. A tab speaks when it comes into or out of view,
 * which nobody does many times a second for long.
 */
const SOCKET_MESSAGE_RATE: MessageRate = { burst: 20, perSecond: 5 };

/**
 * One player's connection to the rest of the site.
 *
 * Whose turn it is lives in each match, and a player in ten matches cannot hold
 * ten sockets open to hear about them, so every match reports here instead and
 * this object is the one thing a tab connects to. It is also what remains when
 * no tab is open: the push subscriptions live in its own storage, so a match
 * that moves while the player is away still reaches them.
 */
export class PlayerDurableObject extends DurableObject<CloudflareBindings> {
  private readonly db: DrizzleSqliteDODatabase;
  /** The build this host runs, which a page has to match to be answered. */
  private buildId = BUILD_ID;
  /** What each socket has left to send. */
  private readonly socketBudgets = new SocketBudgets(SOCKET_MESSAGE_RATE);

  constructor(ctx: DurableObjectState, env: CloudflareBindings) {
    super(ctx, env);
    this.db = drizzle(ctx.storage);
    ctx.blockConcurrencyWhile(async () => {
      await migrate(this.db, migrations);
    });
    this.closeStaleSockets();
  }

  /**
   * A tab holds its socket for days, and the object sleeps through a deploy
   * meanwhile: a socket accepted by another build wakes here, and is told to
   * reload before it hears anything in this build's shape.
   */
  private closeStaleSockets(): void {
    for (const ws of this.ctx.getWebSockets()) {
      if (this.isStale(ws)) closeStale(ws);
    }
  }

  private isStale(ws: WebSocket): boolean {
    return !isSameBuild(this.buildId, readAttachment(ws).buildId);
  }

  async fetch(request: Request): Promise<Response> {
    if (request.headers.get("Upgrade") !== "websocket") {
      return new Response("Not found", { status: 404 });
    }

    const session = await getRequestSession(request);
    if (!session) {
      return new Response("Unauthorized", { status: 401 });
    }

    // The worker addresses this object by the name it derives from the session
    // it just checked. Recording who that was, and refusing anyone else, means
    // a mistake in that derivation shows up as a refusal rather than as one
    // player reading another's notifications.
    const identity = await this.ctx.storage.get<string>(IDENTITY_KEY);
    if (identity === undefined) {
      await this.ctx.storage.put(IDENTITY_KEY, session.user.id);
    } else if (identity !== session.user.id) {
      return new Response("Forbidden", { status: 403 });
    }

    try {
      await requireRateLimit(this.env.WS_UPGRADE_RATE_LIMITER, `player:${session.user.id}`, 10);
    } catch (response) {
      if (response instanceof Response) return response;
      throw response;
    }

    return this.handleWebSocketUpgrade(request);
  }

  private handleWebSocketUpgrade(request: Request): Response {
    const stale = staleUpgrade(this.buildId, request);
    if (stale !== null) return stale;

    const { 0: client, 1: server } = new WebSocketPair();
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment({
      visible: true,
      buildId: this.buildId,
      openedAt: Date.now(),
    } satisfies PlayerSocketAttachment);
    // A ping is answered without waking this object, so a tab may hold the
    // socket open for days at no cost.
    this.ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
    sendJson(server, { type: "ready" });
    this.closeExcessSockets(server);

    return new Response(null, { status: 101, webSocket: client });
  }

  /**
   * Close sockets beyond {@link MAX_SOCKETS}, keeping `newest`, the one just
   * opened: tabs out of view before tabs in view, and the oldest first.
   */
  private closeExcessSockets(newest: WebSocket): void {
    const older = this.ctx
      .getWebSockets()
      .filter((ws) => ws !== newest)
      .map((ws) => ({ ws, ...readAttachment(ws) }))
      .sort((a, b) => Number(a.visible) - Number(b.visible) || a.openedAt - b.openedAt);
    for (const { ws } of older.slice(0, Math.max(0, older.length - (MAX_SOCKETS - 1)))) {
      closeSocket(ws, PLAYER_SOCKET_SUPERSEDED, "opened in too many places");
    }
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    if (this.isStale(ws)) {
      closeStale(ws);
      return;
    }
    const limits = { maxLength: MAX_MESSAGE_LENGTH, budgets: this.socketBudgets, now: Date.now() };
    if (!admitSocketMessage(ws, message, limits)) return;
    let parsed: unknown;
    try {
      const text = typeof message === "string" ? message : new TextDecoder().decode(message);
      parsed = JSON.parse(text);
    } catch {
      return;
    }

    const client = parsePlayerClientMessage(parsed);
    if (client === null) {
      return;
    }
    ws.serializeAttachment({
      ...readAttachment(ws),
      visible: client.visible,
    } satisfies PlayerSocketAttachment);
  }

  async webSocketError(_ws: WebSocket, error: unknown): Promise<void> {
    console.error("WebSocket error in player DO:", error);
  }

  /**
   * Tell this player that a match has moved.
   *
   * Every open tab hears it either way, because a tab showing a stale count is
   * the thing this replaced polling to avoid. Whether the player is *told* is
   * the separate question: a turn that opened while no tab is being read is
   * collected for a notification, and one that merely closed never is.
   */
  async notify(notification: PlayerNotification): Promise<void> {
    this.broadcast(notification);

    if (notification.type !== "turnStarted" || this.hasVisibleTab()) {
      return;
    }

    // Collecting a turn nothing could ever carry would wake this object ten
    // seconds later only to throw the turn away, once for every turn of every
    // match, in a deployment that has no notifications configured at all.
    if (!this.canDeliverPush()) {
      return;
    }

    this.db
      .insert(pendingTurnsTable)
      .values({
        matchId: notification.matchId,
        matchName: notification.matchName,
        deadlineAt: notification.deadlineAt === null ? null : new Date(notification.deadlineAt),
        queuedAt: new Date(),
      })
      .onConflictDoUpdate({
        target: pendingTurnsTable.matchId,
        set: {
          matchName: notification.matchName,
          deadlineAt: notification.deadlineAt === null ? null : new Date(notification.deadlineAt),
        },
      })
      .run();

    // An alarm already set is one this turn joins rather than replaces, which
    // is what makes the wait a collecting window instead of a rolling delay.
    if ((await this.ctx.storage.getAlarm()) === null) {
      await this.ctx.storage.setAlarm(Date.now() + PUSH_DIGEST_DELAY_MS);
    }
  }

  /** Send whatever turns have collected, and retry the ones that would not go. */
  async alarm(): Promise<void> {
    const pending = this.db
      .select()
      .from(pendingTurnsTable)
      .orderBy(asc(pendingTurnsTable.queuedAt))
      .all();
    if (pending.length === 0) {
      return;
    }

    const batch = pending.map((turn) => turn.matchId);

    // A player who came back while the turns were collecting has already read
    // them on the socket, so the notification is dropped rather than sent late.
    if (this.hasVisibleTab()) {
      this.clearPending(batch);
      await this.ctx.storage.delete(PUSH_FAILURES_KEY);
      return;
    }

    // A browser that dropped its subscription, or a key withdrawn, between the
    // turn being collected and this alarm. Holding these would announce a turn
    // long since played the next time a browser subscribed.
    //
    // Keys that cannot sign are the same as none: every send would fail the
    // same way, so the turns are let go and the failure is reported once.
    const keys = this.vapidKeys();
    if (keys === null || !this.canDeliverPush() || !(await checkVapidKeys(keys))) {
      this.clearPending(batch);
      await this.ctx.storage.delete(PUSH_FAILURES_KEY);
      return;
    }
    // Rows stored before the cap existed are trimmed here too, so no send
    // reaches more browsers than a player could have subscribed today.
    this.trimPushSubscriptions();
    const subscriptions = this.db.select().from(pushSubscriptionsTable).all();

    const payload = buildTurnDigest(
      pending.map((turn) => ({ matchId: turn.matchId, matchName: turn.matchName })),
    );

    const results = await Promise.all(
      subscriptions.map(async (subscription) => {
        try {
          return await sendWebPush(subscription as PushSubscription, payload, keys);
        } catch (error) {
          // Whatever a push service or a subscription gets wrong comes back as
          // a result, so a throw is this site failing to build or sign the
          // message. That is no fault of the browser's and must not count
          // towards forgetting it.
          console.error("Failed to prepare a push notification:", error);
          return null;
        }
      }),
    );

    let delivered = false;
    let failedLocally = false;
    for (const [index, result] of results.entries()) {
      const subscription = subscriptions[index]!;
      if (result === null) {
        failedLocally = true;
        continue;
      }
      if (result.ok) {
        delivered = true;
        if (subscription.failureCount !== 0) {
          this.db
            .update(pushSubscriptionsTable)
            .set({ failureCount: 0 })
            .where(eq(pushSubscriptionsTable.endpoint, subscription.endpoint))
            .run();
        }
        continue;
      }

      // The push service reporting a subscription gone is the browser having
      // dropped it, which is an ordinary end and not a failure to retry.
      if (result.isGone || subscription.failureCount + 1 >= MAX_PUSH_FAILURES) {
        this.db
          .delete(pushSubscriptionsTable)
          .where(eq(pushSubscriptionsTable.endpoint, subscription.endpoint))
          .run();
        continue;
      }

      this.db
        .update(pushSubscriptionsTable)
        .set({ failureCount: sql`${pushSubscriptionsTable.failureCount} + 1` })
        .where(eq(pushSubscriptionsTable.endpoint, subscription.endpoint))
        .run();
    }

    // Reaching one of the player's browsers is reaching the player, so the
    // batch is done even if another browser has to be tried again later. What
    // is retried is that browser's next notification, never this one, because
    // a turn held for a slow device is announced after it has been played.
    //
    // A batch this site could not build is dropped too. Trying it again builds
    // the same message and fails the same way, holding every later turn behind
    // it, so the turns go unannounced instead and the browsers are kept.
    if (
      delivered ||
      failedLocally ||
      this.db.select().from(pushSubscriptionsTable).all().length === 0
    ) {
      this.clearPending(batch);
      await this.ctx.storage.delete(PUSH_FAILURES_KEY);
      return;
    }

    // Nothing got through and something is still worth trying, so the turns
    // stay and the next attempt waits longer than the last.
    const failures = ((await this.ctx.storage.get<number>(PUSH_FAILURES_KEY)) ?? 0) + 1;
    await this.ctx.storage.put(PUSH_FAILURES_KEY, failures);
    const delay = Math.min(PUSH_RETRY_BASE_MS * 2 ** (failures - 1), MAX_PUSH_RETRY_MS);
    await this.ctx.storage.setAlarm(Date.now() + delay);
  }

  /** Record a browser the player has allowed notifications on. */
  async addPushSubscription(
    subscription: PushSubscription & { label?: string | null },
  ): Promise<void> {
    this.db
      .insert(pushSubscriptionsTable)
      .values({
        endpoint: subscription.endpoint,
        p256dh: subscription.p256dh,
        auth: subscription.auth,
        label: subscription.label ?? null,
        createdAt: new Date(),
        failureCount: 0,
      })
      .onConflictDoUpdate({
        target: pushSubscriptionsTable.endpoint,
        // A browser that subscribes again has rotated its keys, and the row is
        // the same browser, so the keys are replaced and its failures forgiven.
        // It is also in use now, so it counts as new against the cap.
        set: {
          p256dh: subscription.p256dh,
          auth: subscription.auth,
          label: subscription.label ?? null,
          createdAt: new Date(),
          failureCount: 0,
        },
      })
      .run();
    this.trimPushSubscriptions();
  }

  /** Forget a browser, because the player turned notifications off on it. */
  async removePushSubscription(endpoint: string): Promise<void> {
    this.db
      .delete(pushSubscriptionsTable)
      .where(eq(pushSubscriptionsTable.endpoint, endpoint))
      .run();
  }

  /** Whether this player has any browser that notifications can reach. */
  async hasPushSubscription(): Promise<boolean> {
    return this.db.select().from(pushSubscriptionsTable).all().length > 0;
  }

  /**
   * Keep only the newest browsers, up to the cap.
   *
   * Newest by when the row was made, then by the order rows were written,
   * because several can be made within the second the timestamp resolves to.
   */
  private trimPushSubscriptions(): void {
    const kept = this.db
      .select({ endpoint: pushSubscriptionsTable.endpoint })
      .from(pushSubscriptionsTable)
      .orderBy(desc(pushSubscriptionsTable.createdAt), desc(sql`rowid`))
      .limit(MAX_PUSH_SUBSCRIPTIONS)
      .all()
      .map((row) => row.endpoint);
    if (kept.length < MAX_PUSH_SUBSCRIPTIONS) {
      return;
    }
    this.db
      .delete(pushSubscriptionsTable)
      .where(notInArray(pushSubscriptionsTable.endpoint, kept))
      .run();
  }

  /**
   * Forget the turns that were just announced, and only those.
   *
   * A send is awaited, and a match that moves during it reaches this object
   * and collects a turn of its own. Naming the batch is what stops that turn
   * being thrown away with the ones it arrived behind, which would lose it
   * with nothing left to announce it.
   */
  private clearPending(matchIds: string[]): void {
    if (matchIds.length === 0) {
      return;
    }
    this.db.delete(pendingTurnsTable).where(inArray(pendingTurnsTable.matchId, matchIds)).run();
  }

  private broadcast(message: PlayerSocketMessage): void {
    for (const socket of this.currentSockets()) {
      try {
        sendJson(socket, message);
      } catch {
        // Ignore closed connections.
      }
    }
  }

  /** True while at least one of the player's tabs is in front of them. */
  private hasVisibleTab(): boolean {
    return this.currentSockets().some((socket) => readAttachment(socket).visible);
  }

  /**
   * The tabs that hear this build. One of another build is still listed for
   * a moment after the sweep on waking closed it, and hears nothing more.
   */
  private currentSockets(): WebSocket[] {
    return this.ctx.getWebSockets().filter((ws) => !this.isStale(ws));
  }

  /**
   * Whether a notification sent now could reach anything.
   *
   * It takes both a browser that has asked for them and a key to sign with,
   * and the same answer decides whether a turn is worth collecting and whether
   * what was collected is still worth sending. Asking it in one place is what
   * keeps those two from disagreeing.
   */
  private canDeliverPush(): boolean {
    if (this.vapidKeys() === null) {
      return false;
    }
    return this.db.select().from(pushSubscriptionsTable).all().length > 0;
  }

  /**
   * The sender identity notifications are signed with, or null without one.
   *
   * A deployment with no keys configured still runs: turns reach every open
   * tab, and only the notifications to a player who has closed them are given
   * up. That is what lets development run without the keys.
   */
  private vapidKeys(): VapidKeys | null {
    return readVapidKeys(this.env as VapidEnvironment);
  }
}

/** A socket's attachment. One from before sockets kept when they opened reads as the oldest. */
function readAttachment(ws: WebSocket): PlayerSocketAttachment {
  const value = ws.deserializeAttachment() as Partial<PlayerSocketAttachment> | null;
  return {
    visible: value?.visible === true,
    buildId: typeof value?.buildId === "string" ? value.buildId : null,
    openedAt: typeof value?.openedAt === "number" ? value.openedAt : 0,
  };
}

function sendJson(ws: WebSocket, message: PlayerSocketMessage): void {
  ws.send(JSON.stringify(message));
}
