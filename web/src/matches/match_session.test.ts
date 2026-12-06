import { describe, expect, it, vi } from "vitest";
import { shallow } from "zustand/vanilla/shallow";
import type { BoardHandle, BoardOutcome, MatchBoardKey } from "#/engine/game_runner.ts";
import type { Observation, ObservedEvent } from "#/wasm/awbrn_server.js";
import type {
  InitialBoardMessage,
  MatchWebSocketMessage,
  PlayerCommand,
  ReviewBoundary,
  ReviewRequest,
  ReviewSeekRequest,
  ReviewStateMessage,
} from "./match_protocol.ts";
import type { MatchArmy } from "./match_armies.ts";
import { matchConnection } from "./match_websocket.ts";
import { REVIEW_FAILED_WORDS } from "./match_review.ts";
import { MatchSession, type SessionEngine } from "./match_session.ts";
import {
  FOG_REVIEW_WORDS,
  createInitialSession,
  boardFailure,
  boardToLoad,
  hasBoard,
  isConnected,
  isReading,
  isReviewBusy,
  reduceSession,
  REVIEW_UNREACHABLE,
  reviewPosition,
  summariesQuestion,
  type BoardEnd,
  type BoardKind,
  type MatchSessionState,
  type ReviewState,
  type SessionEffect,
  type SessionEvent,
} from "./match_session_machine.ts";
import {
  momentSlice,
  outlineFallDays,
  pageSlice,
  readingLog,
  reviewKeysSlice,
} from "./match_session_slices.ts";

/** A board as the session reads it: the day, and each seat's standing. */
function board(day = 1, players: { status?: string; power?: string }[] = [{}, {}]): Observation {
  return {
    turn: { day },
    players: players.map((player, slot) => ({
      id: String(slot),
      status: player.status ?? "active",
      power_state: { type: player.power ?? "none" },
    })),
    units: [],
    board: { tiles: [] },
    settings: { fog: false },
  } as unknown as Observation;
}

/** A power going up, which every log line says. */
const POWER: ObservedEvent[] = [
  { type: "public-event", kind: "power-activated" } as unknown as ObservedEvent,
];

function boundary(day: number, actingSlot: number | null, activeSlot: number): ReviewBoundary {
  return { day, actingSlot, activeSlot };
}

/** One action as a seat is sent it, reaching boundary `index`. */
function update(
  index: number,
  options: { post?: Observation; events?: ObservedEvent[]; acting?: number; active?: number } = {},
): Extract<MatchWebSocketMessage, { type: "playerUpdate" }> {
  const acting = options.acting ?? 0;
  const active = options.active ?? 0;
  return {
    type: "playerUpdate",
    index,
    boundary: boundary(1, acting, active),
    activePlayerSlot: active,
    phase: "PlayerTurn",
    players: [],
    transition: { post: options.post ?? board(), events: options.events ?? [] },
  };
}

function opening(observation: Observation | null = board(), latestIndex = 0): InitialBoardMessage {
  return {
    type: "initialBoard",
    mapId: "map",
    revision: 1,
    map: {} as InitialBoardMessage["map"],
    gameState:
      observation === null
        ? null
        : ({
            viewerSlotIndex: 0,
            latestIndex,
            day: 1,
            activePlayerSlot: 0,
            phase: "PlayerTurn",
            players: [],
            observation,
          } as unknown as InitialBoardMessage["gameState"]),
  };
}

const OPENED: SessionEvent = { type: "socket", status: "connected", stopped: null };
const DROPPED: SessionEvent = { type: "socket", status: "disconnected", stopped: null };

/** The state after a run of events, from `from`. */
function after(events: SessionEvent[], from: MatchSessionState = createInitialSession()) {
  let state = from;
  const effects: SessionEffect[] = [];
  for (const event of events) {
    const step = reduceSession(state, event);
    state = step.state;
    effects.push(...step.effects);
  }
  return { state, effects };
}

/** The session asked for board 1, and the engine took it. */
const BOARD_ONE: SessionEvent[] = [
  { type: "boardAsked", ticket: 1, kind: "live", isAgain: false },
  { type: "boardTaken", ticket: 1 },
];

/**
 * A seat connected on an open socket, with the outline `length` long, on the
 * board numbered 1, which the engine took.
 */
function seated(length = 1): MatchSessionState {
  return after([
    OPENED,
    opening(),
    ...BOARD_ONE,
    { type: "connected", slotIndex: 0 },
    { type: "outlineAsked" },
    {
      type: "reviewOutline",
      boundaries: Array.from({ length }, (_, index) => boundary(1, index === 0 ? null : 0, 0)),
    },
  ]).state;
}

function reading(state: MatchSessionState, total: number): MatchSessionState {
  return after(
    [
      { type: "readingBegun" },
      { type: "seekAsked", isSent: true },
      {
        type: "reviewState",
        seek: 1,
        index: 0,
        latestIndex: total,
        observation: board(),
        transition: null,
        isScrub: false,
      },
    ],
    state,
  ).state;
}

/** Whether the keys wait on a question a reading has out. */
function isBusy(review: ReviewState): boolean {
  return isReading(review) && review.isBusy;
}

describe("an action landing in a live match", () => {
  it("grows the outline by the boundary it carries", () => {
    const { state } = after([update(1, { acting: 0, active: 1 })], seated(1));
    expect(state.outline).toEqual([boundary(1, null, 0), boundary(1, 0, 1)]);
    expect(state.outlineStatus).toBe("current");
    expect(state.activeSlot).toBe(1);
  });

  it("asks for the outline again when it lands past its end, as one was missed", () => {
    const { state } = after([update(3)], seated(1));
    expect(state.outline).toHaveLength(1);
    expect(state.outlineStatus).toBe("unasked");
  });

  it("leaves an outline that already holds it as it is", () => {
    const outline = seated(3);
    const { state } = after([update(2)], outline);
    expect(state.outline).toBe(outline.outline);
    expect(state.outlineStatus).toBe("current");
  });

  it("is counted by the outline on its way, which holds everything sent before it", () => {
    const asked = after([
      OPENED,
      opening(),
      { type: "connected", slotIndex: 0 },
      { type: "outlineAsked" },
    ]).state;
    const { state } = after([update(5)], asked);
    expect(state.outline).toBeNull();
    expect(state.outlineStatus).toBe("asked");
  });

  it("keys its line by the index it carries, with no outline to count from", () => {
    const { state } = after([update(7, { events: POWER })], after([opening(board(), 6)]).state);
    expect([...state.seen.keys()]).toEqual([7]);
    expect(state.seen.get(7)?.isMeasured).toBe(true);
  });

  it("measures its line only against the board just before it", () => {
    // The board the page holds is boundary 0: the actions between it and 7
    // were missed, and the host's line for 7 is to win over the page's.
    const { state } = after([update(7, { events: POWER })], after([opening()]).state);
    expect(state.seen.get(7)?.isMeasured).toBe(false);
  });

  it("is said with the seat that took it, and bare for the viewer's own", () => {
    const viewer = seated();
    const theirs = after([update(1, { events: POWER, acting: 1, active: 1 })], viewer).effects;
    expect(theirs).toContainEqual(
      expect.objectContaining({
        type: "announce",
        seen: expect.objectContaining({ actorSlot: 1, isBoardPlaying: true }),
      }),
    );
    const own = after([update(1, { events: POWER, acting: 0, active: 1 })], viewer).effects;
    expect(own).toContainEqual(
      expect.objectContaining({
        type: "announce",
        seen: expect.objectContaining({ actorSlot: null }),
      }),
    );
  });

  it("goes on the live board, which a reading holds at the edge, and is said as held", () => {
    const { effects } = after([update(1, { events: POWER })], reading(seated(1), 0));
    expect(effects.map((effect) => effect.type)).toEqual(["announce", "applyLive"]);
    expect(effects[0]).toMatchObject({ seen: { isBoardPlaying: false } });
  });

  it("settles the orders the board now shows done", () => {
    const waiting = after([
      { type: "connected", slotIndex: 0 },
      { type: "trackedOrderSent", order: { power: "cop" } },
      { type: "trackedOrderSent", order: "resign" },
      { type: "trackedOrderSent", order: "endTurn" },
    ]).state;
    expect(waiting.pending).toEqual({ endTurn: true, resign: true, power: "cop" });

    // Another seat's update ends the turn order, and shows neither the power
    // nor the resignation yet.
    const still = after([update(1, { post: board(1, [{}, {}]) })], waiting).state;
    expect(still.pending).toEqual({ endTurn: false, resign: true, power: "cop" });

    const done = after(
      [update(2, { post: board(1, [{ status: "resigned", power: "power" }, {}]) })],
      still,
    ).state;
    expect(done.pending).toEqual({ endTurn: false, resign: false, power: undefined });
  });
});

describe("the frames that open a connection", () => {
  it("open on the board, its turn and its falls", () => {
    const { state } = after([opening(board(3, [{ status: "timed-out" }, {}]))]);
    expect(state.livePost?.turn.day).toBe(3);
    expect(state.activeSlot).toBe(0);
    expect(state.falls.get(0)).toEqual({ day: null, reason: "Clock ran out" });
  });

  it("show a watcher of a fogged match no turn", () => {
    const { state } = after([
      opening(null),
      { type: "spectatorNotice", fogActive: true },
      { type: "connected", slotIndex: null },
    ]);
    expect(state.activeSlot).toBeNull();
    expect(state.spectatorFogActive).toBe(true);
  });

  it("ask the outline again on each connection, and keep a seat's log only for that seat", () => {
    const seen = after([update(1, { events: POWER })], seated(1)).state;
    const again = after([opening(), { type: "connected", slotIndex: 0 }], seen).state;
    expect(again.outlineStatus).toBe("unasked");
    expect(again.seen.size).toBe(1);

    // A hotseat handoff to the account's other seat: that seat's log is not
    // this one's.
    const handed = after([opening(), { type: "connected", slotIndex: 1 }], seen).state;
    expect(handed.viewerSlot).toBe(1);
    expect(handed.seen.size).toBe(0);
    expect(handed.told.size).toBe(0);
    expect(handed.readPost).toBeNull();
  });

  it("settle every order and error the last connection left", () => {
    const { state } = after(
      [
        { type: "trackedOrderSent", order: "endTurn" },
        { type: "error", message: "refused" },
        { type: "trackedOrderSent", order: "resign" },
        { type: "connected", slotIndex: 0 },
      ],
      seated(),
    );
    expect(state.pending).toEqual({ endTurn: false, resign: false, power: undefined });
    expect(state.matchError).toBeNull();
  });
});

describe("a reading, phase by phase", () => {
  const live = () => seated(3);
  const entering = () => after([{ type: "readingBegun" }], seated(3)).state;
  const shown = () => reading(seated(3), 2);
  const returning = () => after([{ type: "returnAsked", isSent: true }], shown()).state;
  /** On the way back before any moment was shown. */
  const returningBare = () => after([{ type: "returnAsked", isSent: true }], entering()).state;
  const phases = { live, entering, reading: shown, returning, returningBare } as const;
  const answer = (observation: Observation | null): SessionEvent => ({
    type: "reviewState",
    seek: 1,
    index: 1,
    latestIndex: 2,
    observation,
    transition: null,
    isScrub: false,
  });
  const refused = (isAnswerComing: boolean): SessionEvent => ({
    type: "reviewFailed",
    request: "reviewSeek",
    reason: "refused",
    isAnswerComing,
  });
  const events = {
    begun: { type: "readingBegun" },
    asked: { type: "seekAsked", isSent: true },
    back: { type: "returnAsked", isSent: true },
    backUnsent: { type: "returnAsked", isSent: false },
    held: { type: "stepHeld", step: { kind: "action", delta: -1 } },
    dragging: { type: "seeking", isSeeking: true },
    answered: answer(board(4)),
    fogged: answer(null),
    refused: refused(false),
    refusedAnswerComing: refused(true),
    dropped: DROPPED,
    failed: { type: "boardFailed", words: "no board" },
    handoff: opening(),
  } satisfies Record<string, SessionEvent>;
  type Row = [
    keyof typeof phases,
    keyof typeof events,
    ReviewState["phase"],
    SessionEffect["type"][],
  ];
  // Every (phase, event) pair a reading can meet, and where it goes. An
  // event that means nothing in a phase leaves it as it was, saying nothing.
  const rows: Row[] = [
    ["live", "begun", "entering", ["enterReading"]],
    ["entering", "begun", "entering", []],
    ["reading", "begun", "reading", []],
    ["returning", "begun", "returning", []],
    ["live", "asked", "live", []],
    ["entering", "asked", "entering", []],
    ["reading", "asked", "reading", []],
    ["returning", "asked", "returning", []],
    ["live", "back", "live", []],
    ["entering", "back", "returning", []],
    ["reading", "back", "returning", []],
    ["returning", "back", "returning", []],
    ["returning", "backUnsent", "returning", []],
    ["reading", "backUnsent", "reading", []],
    ["live", "held", "live", []],
    ["entering", "held", "entering", []],
    ["reading", "held", "reading", []],
    // Held on the way back, and dropped as it lands (see below).
    ["returning", "held", "returning", []],
    ["live", "dragging", "live", []],
    ["entering", "dragging", "entering", []],
    ["reading", "dragging", "reading", []],
    ["returning", "dragging", "returning", []],
    ["live", "answered", "live", ["settleSeek"]],
    ["entering", "answered", "reading", ["showMoment", "settleSeek"]],
    ["reading", "answered", "reading", ["showMoment", "settleSeek"]],
    ["returning", "answered", "live", ["exitReading", "settleSeek"]],
    ["returningBare", "answered", "live", ["exitReading", "settleSeek"]],
    ["live", "fogged", "live", ["settleSeek"]],
    ["entering", "fogged", "entering", ["resetSeeks"]],
    ["reading", "fogged", "reading", ["resetSeeks"]],
    ["returning", "fogged", "reading", ["resetSeeks"]],
    ["returningBare", "fogged", "entering", ["resetSeeks"]],
    ["live", "refused", "live", []],
    ["entering", "refused", "live", ["exitReading"]],
    ["reading", "refused", "reading", []],
    ["returning", "refused", "live", ["exitReading"]],
    ["entering", "refusedAnswerComing", "entering", []],
    ["reading", "refusedAnswerComing", "reading", []],
    ["returning", "refusedAnswerComing", "returning", []],
    // Nothing is read, so nothing is given back (CR 4819154971).
    ["live", "dropped", "live", ["resetSeeks"]],
    ["entering", "dropped", "live", ["resetSeeks", "exitReading"]],
    ["reading", "dropped", "live", ["resetSeeks", "exitReading"]],
    ["returning", "dropped", "live", ["resetSeeks", "exitReading"]],
    ["live", "failed", "live", []],
    ["entering", "failed", "live", ["resetSeeks"]],
    ["reading", "failed", "live", ["resetSeeks"]],
    ["returning", "failed", "live", ["resetSeeks"]],
    ["returningBare", "failed", "live", ["resetSeeks"]],
    // The new board is asked for as it comes, once the last seat's reading
    // has let the old one go.
    ["live", "handoff", "live", ["askBoard"]],
    ["entering", "handoff", "live", ["resetSeeks", "exitReading", "askBoard"]],
    ["reading", "handoff", "live", ["resetSeeks", "exitReading", "askBoard"]],
    ["returning", "handoff", "live", ["resetSeeks", "exitReading", "askBoard"]],
    ["returningBare", "handoff", "live", ["resetSeeks", "exitReading", "askBoard"]],
  ];
  it.each(rows)("%s, %s: goes to %s, doing %j", (phase, event, next, effects) => {
    const step = reduceSession(phases[phase](), events[event]);
    expect(step.state.review.phase).toBe(next);
    expect(step.effects.map((effect) => effect.type)).toEqual(effects);
  });

  it("an event a phase ignores leaves the state as it was", () => {
    const from = live();
    for (const event of ["back", "held", "dragging", "refused"] as const) {
      expect(reduceSession(from, events[event]).state).toBe(from);
    }
    const out = returning();
    expect(reduceSession(out, events.begun).state).toBe(out);
    expect(reduceSession(out, events.back).state).toBe(out);
  });

  it("keeps the moment a reading was on, on the way back and when the way back fails", () => {
    const out = returning();
    expect(out.review).toMatchObject({ phase: "returning", position: { index: 0, total: 2 } });
    const failed = reduceSession(out, events.fogged).state;
    expect(failed.review).toMatchObject({ phase: "reading", position: { index: 0, total: 2 } });
    expect(failed.reviewError).toBe(FOG_REVIEW_WORDS);
  });

  it("waits on what it was asked in every phase out of play, and nowhere else", () => {
    const busy = (state: MatchSessionState, event: keyof typeof events) =>
      isBusy(reduceSession(state, events[event]).state.review);
    expect(busy(live(), "asked")).toBe(false);
    expect(busy(entering(), "asked")).toBe(true);
    expect(busy(shown(), "held")).toBe(true);
    expect(busy(returning(), "asked")).toBe(true);
    // An answer, or a refusal nothing more is coming after, gives the keys back.
    expect(isBusy(after([events.asked, events.answered], shown()).state.review)).toBe(false);
    expect(isBusy(after([events.asked, events.refused], shown()).state.review)).toBe(false);
    expect(isBusy(after([events.asked, events.refusedAnswerComing], shown()).state.review)).toBe(
      true,
    );
  });

  it("lets go of a step held for an outline that will not come, the moment staying shown", () => {
    const held = after([{ type: "stepHeld", step: { kind: "turn", delta: -1 } }], shown()).state;
    const { state, effects } = after(
      [
        {
          type: "reviewFailed",
          request: "reviewOutline",
          reason: "refused",
          isAnswerComing: false,
        },
      ],
      held,
    );
    expect(state.review).toMatchObject({ phase: "reading", heldStep: null, isBusy: false });
    expect(effects).toEqual([]);
  });

  it("drops a step held on the way back as the way back lands, as the page always has", () => {
    const held = after([events.held], returning()).state;
    expect(held.review).toMatchObject({ phase: "returning", heldStep: { delta: -1 } });
    const { state, effects } = after([events.answered], held);
    expect(state.review).toEqual({ phase: "live", returnDay: 4 });
    expect(effects.map((effect) => effect.type)).toEqual(["exitReading", "settleSeek"]);
  });

  it("puts the day of the board it went back to on the live phase, and a drop no day", () => {
    const back = reduceSession(returning(), answer(board(5))).state;
    expect(back.review).toEqual({ phase: "live", returnDay: 5 });
    expect(reduceSession(back, DROPPED).state.review).toEqual({ phase: "live", returnDay: 5 });
    expect(reduceSession(shown(), DROPPED).state.review).toEqual({
      phase: "live",
      returnDay: null,
    });
  });
});

describe("a connection that drops", () => {
  it("takes the reading, the outline and every order with it, and lets the engine go", () => {
    const read = reading(seated(4), 3);
    const { state, effects } = after(
      [{ type: "trackedOrderSent", order: "endTurn" }, DROPPED],
      read,
    );
    expect(isConnected(state)).toBe(false);
    expect(state.review.phase).toBe("live");
    expect(reviewPosition(state.review)).toBeNull();
    expect(state.outline).toBeNull();
    expect(state.outlineStatus).toBe("unasked");
    expect(state.pending.endTurn).toBe(false);
    expect(effects.map((effect) => effect.type)).toContain("exitReading");
    expect(effects.map((effect) => effect.type)).toContain("resetSeeks");
  });
});

describe("the connection the page shows", () => {
  const status = (events: SessionEvent[]) =>
    matchConnection({ isSignedOut: false, ...after(events).state.socket });
  const stopped = (stop: "superseded" | "stale" | "failed"): SessionEvent => ({
    type: "socket",
    status: "disconnected",
    stopped: stop,
  });

  it("is a first one until one opens, and refused when that fails", () => {
    expect(status([])).toBe("connecting");
    expect(status([DROPPED])).toBe("refused");
    expect(status([DROPPED, OPENED])).toBe("connected");
    expect(matchConnection({ isSignedOut: true, ...createInitialSession().socket })).toBe(
      "signedOut",
    );
  });

  it("is being retried once one that opened drops", () => {
    expect(status([OPENED, DROPPED])).toBe("reconnecting");
    expect(status([OPENED, DROPPED, { type: "socket", status: "connecting", stopped: null }])).toBe(
      "reconnecting",
    );
  });

  it("stopped for good is not retried, whether or not one opened first", () => {
    expect(status([OPENED, stopped("superseded")])).toBe("stopped");
    expect(status([stopped("stale")])).toBe("stopped");
    expect(status([OPENED, stopped("failed")])).toBe("stopped");
    // Asked to try again, it is a dropped connection being retried.
    expect(
      status([OPENED, stopped("failed"), { type: "socket", status: "connecting", stopped: null }]),
    ).toBe("reconnecting");
  });

  it("lets the engine go once, however the drop is told", () => {
    const dropped = after(
      [{ type: "socket", status: "error", stopped: null }],
      reading(seated(4), 3),
    );
    expect(dropped.effects.map((effect) => effect.type)).toEqual(["resetSeeks", "exitReading"]);
    // The close that follows an error, and a stop said after it, ask nothing more.
    const { effects } = after([DROPPED, stopped("failed")], dropped.state);
    expect(effects).toEqual([]);
  });

  it("stopped takes the reading and every order with it, as a drop does", () => {
    const { state, effects } = after(
      [{ type: "trackedOrderSent", order: "endTurn" }, stopped("stale")],
      reading(seated(4), 3),
    );
    expect(state.review.phase).toBe("live");
    expect(state.pending.endTurn).toBe(false);
    expect(effects.map((effect) => effect.type)).toEqual(["resetSeeks", "exitReading"]);
  });
});

describe("a board the session asks for", () => {
  const asked = (ticket: number, kind: BoardKind = "live", isAgain = false): SessionEvent => ({
    type: "boardAsked",
    ticket,
    kind,
    isAgain,
  });
  const taken = (ticket: number): SessionEvent => ({ type: "boardTaken", ticket });
  const ended = (ticket: number, outcome: BoardEnd): SessionEvent => ({
    type: "boardEnded",
    ticket,
    outcome,
  });
  // A seat's board is the one numbered 1, which the engine took.
  const failed = ended(1, { kind: "failed", words: "no board" });
  const reloading: SessionEvent = { type: "boardReloading" };

  it("ends a reading, which has no board left to hand back to", () => {
    const { state, effects } = after([failed], reading(seated(3), 2));
    expect(state.review).toEqual({ phase: "live", returnDay: null });
    expect(boardFailure(state)).toBe("no board");
    expect(effects).toEqual([{ type: "resetSeeks" }]);
  });

  it("leaves a live board's phase as it was", () => {
    const { state, effects } = after([failed], seated(3));
    expect(state.review.phase).toBe("live");
    expect(effects).toEqual([]);
  });

  it("hands the engine no action while the board has failed, and takes it in, so the next board is the newest", () => {
    const down = after([failed], seated(1)).state;
    const { state, effects } = after([update(1, { post: board(2) })], down);
    // The board loaded in its place, on Try again, already shows it.
    expect(effects.map((effect) => effect.type)).toEqual(["announce"]);
    expect(boardToLoad(state)).toEqual(board(2));
    expect(state.liveIndex).toBe(1);
  });

  it("asks on Try again for the live board as it stands, at a fresh view", () => {
    const down = after([failed, update(1, { post: board(2) })], seated(1)).state;
    const { state, effects } = after([reloading], down);
    expect(state.boardLoad).toEqual({ status: "reloading" });
    expect(effects).toEqual([
      {
        type: "askBoard",
        map: down.initialBoard!.map,
        live: { observation: board(2), index: 1 },
        isAgain: false,
      },
    ]);
  });

  it("puts an action on the board again once one is loading in its place", () => {
    const again = after([failed, reloading, asked(2)], seated(1)).state;
    const { effects } = after([update(1)], again);
    expect(effects.map((effect) => effect.type)).toEqual(["announce", "applyLive"]);
  });

  it("offers no reading from the failure until the board loaded in its place is taken", () => {
    const down = after([failed], seated(3)).state;
    expect(reduceSession(down, { type: "readingBegun" }).state).toBe(down);
    expect(isReviewBusy(down)).toBe(true);

    const again = after([reloading, asked(2)], down).state;
    expect(boardFailure(again)).toBeNull();
    expect(hasBoard(again)).toBe(false);
    expect(isReviewBusy(again)).toBe(true);
    expect(reduceSession(again, { type: "readingBegun" }).state).toBe(again);

    const open = after([taken(2)], again).state;
    expect(hasBoard(open)).toBe(true);
    expect(isReviewBusy(open)).toBe(false);
    expect(reduceSession(open, { type: "readingBegun" }).state.review.phase).toBe("entering");
  });

  it("hears a board taken, or a try again, only after a failure", () => {
    const ready = seated(3);
    expect(reduceSession(ready, taken(1)).state).toBe(ready);
    expect(reduceSession(ready, reloading).state).toBe(ready);
    const down = after([failed], ready).state;
    expect(reduceSession(down, taken(1)).state).toBe(down);
  });

  it("loads a board sent afresh in place of one that failed", () => {
    const down = after([failed], seated(3)).state;
    const { state: sent, effects } = after([opening()], down);
    expect(sent.boardLoad).toEqual({ status: "reloading" });
    // Nothing is on screen to keep the view of.
    expect(effects).toMatchObject([{ type: "askBoard", isAgain: false }]);
    expect(after([asked(2), taken(2)], sent).state.boardLoad).toEqual({ status: "ready" });
  });

  it("keeps the view of the kind of board on screen sent again, and asks nothing for the map only sent again", () => {
    expect(after([opening()], seated(3)).effects).toMatchObject([
      { type: "askBoard", isAgain: true },
    ]);

    const watched = after([OPENED, opening(null), asked(1, "map"), taken(1)]).state;
    expect(after([opening(null)], watched).effects).toEqual([]);
    // A live board in its place is no board on screen.
    expect(after([opening()], watched).effects).toMatchObject([
      { type: "askBoard", isAgain: false },
    ]);
  });

  it("passes over news of a board another asked for since has replaced", () => {
    const replaced = after([asked(2)], seated(3)).state;
    expect(reduceSession(replaced, failed).state).toBe(replaced);
    expect(reduceSession(replaced, taken(1)).state).toBe(replaced);
    expect(reduceSession(replaced, ended(1, { kind: "opened" })).state).toBe(replaced);
    const superseded = after([ended(2, { kind: "superseded" })], replaced).state;
    expect(superseded.boardAsk).toMatchObject({ ticket: 2, outcome: "superseded" });
    expect(hasBoard(superseded)).toBe(true);
  });

  it("counts a board opened at a fresh view once, and none whose view stays", () => {
    const start = seated(3);
    expect(start.boardAsk.openings).toBe(1);
    const kept = after(
      [asked(2, "live", true), taken(2), ended(2, { kind: "opened" })],
      start,
    ).state;
    expect(kept.boardAsk).toMatchObject({ openings: 1, outcome: "opened", shown: "live" });
    // The engine's word that it opened may come before the word it took it.
    const fresh = after([asked(3), ended(3, { kind: "opened" }), taken(3)], kept).state;
    expect(fresh.boardAsk).toMatchObject({ openings: 2, outcome: "opened" });
  });

  it("says a board the engine refused as failing, and forgets the board on screen", () => {
    const { state } = after(
      [asked(2), ended(2, { kind: "refused", words: "no worker" })],
      seated(3),
    );
    expect(boardFailure(state)).toBe("no worker");
    expect(state.boardAsk).toMatchObject({ ticket: 2, outcome: "refused", shown: null });
  });

  it("waits for the first board before any reading, as the page says it is loading", () => {
    const open = after([OPENED, { type: "connected", slotIndex: 0 }]).state;
    expect(open.boardLoad).toEqual({ status: "waiting" });
    expect(hasBoard(open)).toBe(false);
    expect(isReviewBusy(open)).toBe(true);
    expect(reduceSession(open, { type: "readingBegun" }).state).toBe(open);
    // Asked for, not yet taken: still waiting.
    const asked = after([opening(), BOARD_ONE[0]!], open).state;
    expect(hasBoard(asked)).toBe(false);
    expect(hasBoard(after([BOARD_ONE[1]!], asked).state)).toBe(true);
  });

  it("hands nothing back for a connection dropped before any board was asked for", () => {
    const { effects } = after([DROPPED], after([OPENED]).state);
    expect(effects).toEqual([{ type: "resetSeeks" }]);
  });

  it("names, on a reading's step, the board it was decided on, not one asked for after", () => {
    const { effects } = after([opening()], reading(seated(3), 2));
    expect(effects).toEqual([
      { type: "resetSeeks" },
      { type: "exitReading", ticket: 1 },
      expect.objectContaining({ type: "askBoard" }),
    ]);
  });

  it("says nothing false of a key pressed, or a drop, before the first board", async () => {
    const run = harness();
    run.open();
    run.session.step("action", -1);
    run.session.seek({ index: 0, isScrub: false });
    run.close();
    run.open();
    run.session.receive(opening(board(), 2));
    await settled();
    expect(run.sent).toEqual([]);
    expect(run.tickets).toEqual([]);
    expect(run.session.getState().reviewError).toBeNull();
    expect(hasBoard(run.session.getState())).toBe(true);
  });

  it("over its socket, asks the host nothing for a key pressed meanwhile", async () => {
    const run = harness();
    await connect(run, 3);
    await run.failBoard();
    run.session.step("action", -1);
    run.session.seek({ index: 0, isScrub: false });
    run.session.scrub(1);
    run.session.readLine(1);
    expect(run.asked("reviewSeek")).toEqual([]);
    expect(run.calls).not.toContain("enterReview");
  });

  it("names the board asked for last on each step of a reading", async () => {
    const run = harness();
    await connect(run, 3);
    run.session.step("action", -1);
    run.answer({ index: 1, latestIndex: 2, observation: board(1), transition: null });
    // A hotseat handoff over the same socket: the reading lets the last
    // seat's board go, and the next board is asked for after it.
    run.session.receive(opening(board(), 2));
    expect(run.sequence.slice(-2)).toEqual(["exitReview", "askBoard"]);
    run.session.step("action", -1);
    expect(run.tickets).toEqual([2, 2, 2, 3]);
  });

  it("asks for a board as its frame comes, before the action sent after it", async () => {
    const run = harness();
    await connect(run, 3);
    await settled();
    // A reconnect's board, and the turn the host owed the viewer, at once.
    run.session.receive(opening(board(5), 4));
    run.session.receive(update(5, { post: board(6) }));
    expect(run.sequence).toEqual(["askBoard", "askBoard", "applyLive"]);
    expect(run.liveIndices).toEqual([5]);
    // The board on screen, sent again: the view stays.
    expect(run.boards.map(({ live, isAgain }) => [live?.index, isAgain])).toEqual([
      [2, false],
      [4, true],
    ]);
  });

  it("passes over a late word from a board a later frame replaced, and asks nothing for it", async () => {
    const run = harness({ isTaken: false });
    await connect(run, 3);
    // Two frames, each with its board, and an action after them.
    run.session.receive(opening(board(5), 5));
    run.session.receive(opening(board(7), 7));
    run.session.receive(update(8));
    // The board the first frame sent is taken late, and then fails.
    const [, first, second] = run.boards;
    first!.take();
    first!.end({ kind: "failed", reason: "late" });
    await settled();
    expect(run.sequence).toEqual(["askBoard", "askBoard", "askBoard", "applyLive"]);
    const state = run.session.store.getState();
    expect(state.boardAsk).toMatchObject({ ticket: second!.ticket, outcome: "asked" });
    expect(boardFailure(state)).toBeNull();
    expect(state.boardAsk.openings).toBe(0);
  });

  it("says a board that could not be asked for as failing, and still sets the store", async () => {
    const run = harness();
    run.throwOnAsk(new Error("engine gone"));
    await connect(run, 3);
    // The frame ran its course: the store has its board, the failure and
    // what came after.
    const state = run.session.store.getState();
    expect(state.initialBoard).not.toBeNull();
    expect(state.viewerSlot).toBe(0);
    expect(boardFailure(state)).toBe("engine gone");
    expect(state.boardAsk).toMatchObject({ ticket: null, outcome: "refused" });
    // A reading has no board to name.
    run.session.step("action", -1);
    expect(run.tickets).toEqual([]);

    run.throwOnAsk(null);
    run.session.reloadBoard();
    await settled();
    expect(run.boards).toMatchObject([{ ticket: 2, isAgain: false }]);
    expect(hasBoard(run.session.getState())).toBe(true);
  });

  it("asks a fogged match's watcher for the map only, drawn in fog, and not again", async () => {
    const run = harness({ isFogged: true });
    run.session.claim();
    run.open();
    run.session.receive(opening(null));
    await settled();
    run.session.receive(opening(null));
    expect(run.calls).toEqual(["claim"]);
    expect(run.boards).toMatchObject([{ live: null, isUnseen: true }]);
    expect(run.session.getState().boardAsk.openings).toBe(1);
  });

  it("says a reading failed when the engine refuses a step of it", async () => {
    const run = harness();
    await connect(run, 3);
    run.refuse();
    run.session.step("action", -1);
    await Promise.resolve();
    await Promise.resolve();
    expect(run.session.getState().reviewError).toBe(REVIEW_FAILED_WORDS);
  });

  it("asks nothing from the try again until the new board is taken, then reads", async () => {
    const run = harness({ isTaken: false });
    await connect(run, 3);
    await run.failBoard();
    expect(run.session.store.getState().boardAsk.outcome).toBe("failed");
    run.session.reloadBoard();
    // The live board as it stands, at a fresh view.
    expect(run.boards.at(-1)).toMatchObject({ live: { index: 2 }, isAgain: false });
    run.session.step("action", -1);
    expect(run.asked("reviewSeek")).toEqual([]);
    expect(run.calls).not.toContain("enterReview");

    await run.takeBoard();
    run.session.step("action", -1);
    expect(run.calls).toContain("enterReview");
    expect(run.asked("reviewSeek")).toMatchObject([{ type: "reviewSeek", index: 1 }]);
  });

  it("passes over the late answer to a seek the failure dropped, and shows the next", async () => {
    const run = harness();
    await connect(run, 3);
    run.session.seek({ index: 1, isScrub: false });
    await run.failBoard();
    run.session.reloadBoard();
    await settled();
    run.session.seek({ index: 0, isScrub: false });
    const [dropped, current] = run.seekIds();
    expect(current).toBeDefined();
    expect(dropped).not.toBe(current);
    // The answer to the dropped seek comes first, and is not this reading's;
    // nor is a refusal of it.
    run.answer({ index: 1, latestIndex: 2, observation: board(7), transition: null }, dropped);
    run.session.receive({
      type: "reviewFailed",
      request: "reviewSeek",
      reason: "refused",
      seek: dropped,
    });
    expect(run.shown).toEqual([]);
    expect(run.session.getState().review).toMatchObject({ phase: "entering", isBusy: true });
    expect(run.session.getState().reviewError).toBeNull();

    run.answer({ index: 0, latestIndex: 2, observation: board(1), transition: null }, current);
    expect(run.shown).toEqual([{ post: board(1), events: [] }]);
    expect(reviewPosition(run.session.getState().review)).toEqual({ index: 0, total: 2 });
  });
});

describe("answers to seeks", () => {
  it("show an answer that comes after a seek the host never answered", async () => {
    const run = harness();
    await connect(run, 5);
    // A drag keeps a few seeks out at once.
    run.session.scrub(1);
    run.session.scrub(2);
    const [lost, next] = run.seekIds();
    expect(next).toBeDefined();
    run.answer({ index: 2, latestIndex: 4, observation: board(2), transition: null }, next);
    expect(run.shown).toEqual([{ post: board(2), events: [] }]);
    const state = run.session.getState();
    expect(reviewPosition(state.review)).toEqual({ index: 2, total: 4 });
    // The seek before it is taken as lost: nothing is out, and the keys are free.
    expect(isReviewBusy(state)).toBe(false);
    // Its answer, should it come after all, is passed over.
    run.answer({ index: 1, latestIndex: 4, observation: board(9), transition: null }, lost);
    expect(run.shown).toHaveLength(1);
  });

  it("pass over an answer that names no seek out", async () => {
    const run = harness();
    await connect(run, 3);
    run.session.seek({ index: 1, isScrub: false });
    run.answer({ index: 1, latestIndex: 2, observation: board(), transition: null }, 999);
    expect(run.shown).toEqual([]);
    expect(isReviewBusy(run.session.getState())).toBe(true);
  });
});

describe("a hotseat handoff", () => {
  it("ends the last seat's reading, and gives the engine the board back", async () => {
    const run = harness();
    await connect(run, 3);
    run.session.seek({ index: 1, isScrub: false });
    run.answer({
      index: 1,
      latestIndex: 2,
      observation: board(),
      transition: null,
    });
    expect(run.session.getState().review.phase).toBe("reading");
    run.session.receive(opening());
    await settled();
    run.session.receive({ type: "connected", slotIndex: 1 });
    expect(run.session.getState().review.phase).toBe("live");
    expect(run.calls.at(-1)).toBe("exitReview");
  });

  it("asks the next seat's lines only once the last seat's question is answered", async () => {
    const run = harness();
    await connect(run, 4);
    expect(run.asked("reviewSummaries")).toHaveLength(1);
    run.session.receive(opening());
    await settled();
    run.session.receive({ type: "connected", slotIndex: 1 });
    run.session.receive({
      type: "reviewOutline",
      boundaries: Array.from({ length: 4 }, (_, index) => boundary(1, index === 0 ? null : 0, 1)),
    });
    // The last seat's run is still out: one goes at a time.
    expect(run.asked("reviewSummaries")).toHaveLength(1);

    run.session.receive({
      type: "reviewSummaries",
      slotIndex: 0,
      outcome: "said",
      first: 1,
      last: 3,
      lines: [],
    });
    expect(run.asked("reviewSummaries")).toEqual([
      { type: "reviewSummaries", first: 1, last: 3 },
      { type: "reviewSummaries", first: 1, last: 3 },
    ]);
    expect(run.session.getState().told.size).toBe(0);
  });
});

describe("the slices the page reads", () => {
  it("are the very same snapshot for one state, read twice", () => {
    const live = seated(3);
    const read = reading(seated(3), 2);
    for (const slice of [pageSlice, reviewKeysSlice, momentSlice, readingLog]) {
      for (const state of [live, read]) expect(slice(state)).toBe(slice(state));
    }
  });

  it("leave the page's slice as it was when an action lands", () => {
    const before = seated(3);
    const page = pageSlice(before);
    const after1 = reduceSession(before, update(3)).state;
    expect(pageSlice(after1)).toBe(page);
    expect(readingLog(after1)).toBeNull();
    // The review keys show the outline, which the action grew.
    expect(reviewKeysSlice(after1)).not.toBe(reviewKeysSlice(before));
  });

  it("give the day each army fell as equal from one action to the next", () => {
    const armies = [
      { entry: { playerId: 0, eliminated: false } },
      { entry: { playerId: 1, eliminated: true } },
    ] as unknown as MatchArmy[];
    const before = after([update(3, { acting: 1, active: 1 })], seated(3)).state;
    const days = outlineFallDays(before, armies, [0, 1]);
    expect(Object.keys(days)).toEqual(["1"]);
    const next = reduceSession(before, update(4)).state;
    expect(shallow(outlineFallDays(next, armies, [0, 1]), days)).toBe(true);
  });
});

describe("an order", () => {
  it("refused puts the board back and says why", () => {
    const { state, effects } = after(
      [
        { type: "trackedOrderSent", order: "endTurn" },
        { type: "error", message: "no" },
      ],
      seated(),
    );
    expect(state.matchError).toBe("no");
    expect(state.pending.endTurn).toBe(false);
    expect(effects).toEqual([{ type: "restoreOrder" }]);
  });

  it("that never left stops waiting and says so", () => {
    const { state } = after(
      [
        { type: "trackedOrderSent", order: "resign" },
        { type: "trackedOrderUnsent", order: "resign", words: "closed" },
      ],
      seated(),
    );
    expect(state.pending.resign).toBe(false);
    expect(state.matchError).toBe("closed");
  });
});

describe("an answer to a reading", () => {
  it("is not put on a board that is live again", () => {
    const { state, effects } = after(
      [
        {
          type: "reviewState",
          seek: 1,
          index: 1,
          latestIndex: 2,
          observation: board(),
          transition: null,
          isScrub: false,
        },
      ],
      seated(3),
    );
    expect(reviewPosition(state.review)).toBeNull();
    expect(effects).toEqual([{ type: "settleSeek", seek: 1 }]);
  });

  it("puts the moment on the board, and plays a step forward as the action", () => {
    const read = reading(seated(3), 2);
    const transition = { post: board(1), events: POWER };
    const { state, effects } = after(
      [
        {
          type: "reviewState",
          seek: 1,
          index: 1,
          latestIndex: 2,
          observation: board(1),
          transition,
          isScrub: false,
        },
      ],
      read,
    );
    expect(reviewPosition(state.review)).toEqual({ index: 1, total: 2 });
    expect(state.readPost?.index).toBe(1);
    // Measured against the moment the step left.
    expect(state.seen.get(1)?.isMeasured).toBe(true);
    expect(effects).toEqual([
      { type: "showMoment", ticket: 1, transition },
      { type: "settleSeek", seek: 1 },
    ]);
  });

  it("shows a scrubbed moment as a position", () => {
    const read = reading(seated(3), 2);
    const { state, effects } = after(
      [
        {
          type: "reviewState",
          seek: 1,
          index: 1,
          latestIndex: 2,
          observation: board(2),
          transition: { post: board(2), events: POWER },
          isScrub: true,
        },
      ],
      read,
    );
    expect(state.seen.size).toBe(0);
    expect(effects[0]).toEqual({
      type: "showMoment",
      ticket: 1,
      transition: { post: board(2), events: [] },
    });
  });

  it("on the way back puts the live board it brings back in play", () => {
    const returning = after([{ type: "returnAsked", isSent: true }], reading(seated(3), 2)).state;
    const live = board(4);
    const { state, effects } = after(
      [
        {
          type: "reviewState",
          seek: 1,
          index: 2,
          latestIndex: 2,
          observation: live,
          transition: null,
          isScrub: false,
        },
      ],
      returning,
    );
    expect(state.review.phase).toBe("live");
    expect(state.review).toEqual({ phase: "live", returnDay: 4 });
    expect(state.livePost).toBe(live);
    expect(effects.map((effect) => effect.type)).toEqual(["exitReading", "settleSeek"]);
  });

  it("with no board says a fogged match is read by its seats alone", () => {
    const { state, effects } = after(
      [
        { type: "readingBegun" },
        {
          type: "reviewState",
          seek: 1,
          index: 0,
          latestIndex: 2,
          observation: null,
          transition: null,
          isScrub: false,
        },
      ],
      seated(3),
    );
    expect(state.reviewError).toBe(FOG_REVIEW_WORDS);
    expect(effects).toContainEqual({ type: "resetSeeks" });
  });
});

describe("a question about the past that went unanswered", () => {
  it("lets a refused outline go unasked on its own again", () => {
    const { state } = after(
      [
        {
          type: "reviewFailed",
          request: "reviewOutline",
          reason: "refused",
          isAnswerComing: false,
        },
      ],
      after([OPENED, { type: "connected", slotIndex: 0 }, { type: "outlineAsked" }]).state,
    );
    expect(state.outlineStatus).toBe("failed");
    expect(state.reviewError).toBeNull();
  });

  it("gives the board back when a step held for the outline will not be taken", () => {
    const held = after(
      [
        OPENED,
        { type: "connected", slotIndex: 0 },
        { type: "readingBegun" },
        { type: "outlineAsked" },
        { type: "stepHeld", step: { kind: "turn", delta: -1 } },
      ],
      after([opening(), ...BOARD_ONE]).state,
    ).state;
    const { state, effects } = after(
      [
        {
          type: "reviewFailed",
          request: "reviewOutline",
          reason: "refused",
          isAnswerComing: false,
        },
      ],
      held,
    );
    expect(state.review).toEqual({ phase: "live", returnDay: 1 });
    expect(effects.map((effect) => effect.type)).toEqual(["exitReading"]);
  });
});

describe("an outline the host could not give", () => {
  it("is asked for again with the next action", () => {
    const failed = after(
      [
        {
          type: "reviewFailed",
          request: "reviewOutline",
          reason: "refused",
          isAnswerComing: false,
        },
      ],
      after([OPENED, opening(), { type: "connected", slotIndex: 0 }, { type: "outlineAsked" }])
        .state,
    ).state;
    expect(failed.outlineStatus).toBe("failed");
    expect(after([update(1)], failed).state.outlineStatus).toBe("unasked");
  });
});

describe("the lines the host is asked for", () => {
  it("are the shown day's unsaid ones, once each, and none for a fogged watcher", () => {
    const state = seated(4);
    expect(summariesQuestion(state)).toEqual({ first: 1, last: 3 });
    const asked = after([{ type: "summariesAsked", first: 1, last: 3 }], state).state;
    expect(summariesQuestion(asked)).toBeNull();

    const fogged = after([
      OPENED,
      { type: "spectatorNotice", fogActive: true },
      { type: "connected", slotIndex: null },
    ]).state;
    expect(summariesQuestion(fogged)).toBeNull();
  });

  it("include one read back without the board before it, until the host says it", () => {
    const power = { kind: "usedPower", name: null, level: null } as const;
    const moment = (seek: number, index: number): SessionEvent => ({
      type: "reviewState",
      seek,
      index,
      latestIndex: 3,
      observation: board(),
      transition: { post: board(), events: POWER },
      isScrub: false,
    });
    const begun: SessionEvent[] = [{ type: "readingBegun" }, { type: "seekAsked", isSent: true }];
    // Read straight from the live board, the line for 3 is the page's
    // guess, shown only until the host's comes.
    const read = after([...begun, moment(1, 3)], seated(4)).state;
    expect(read.seen.get(3)?.isMeasured).toBe(false);
    expect(summariesQuestion(read)).toEqual({ first: 1, last: 3 });
    const told = after(
      [
        {
          type: "reviewSummaries",
          slotIndex: 0,
          outcome: "said",
          first: 3,
          last: 3,
          lines: [{ index: 3, summary: power }],
        },
      ],
      read,
    ).state;
    expect(summariesQuestion(told)).toEqual({ first: 1, last: 2 });

    // Stepped to from the board before it, the page's line is measured,
    // and the host is not asked for it.
    const stepped = after([...begun, moment(1, 2), moment(2, 3)], seated(4)).state;
    expect(stepped.seen.get(3)?.isMeasured).toBe(true);
    expect(summariesQuestion(stepped)).toEqual({ first: 1, last: 2 });
  });

  it("keep the lines told to this seat, and none told to another", () => {
    const moved = { kind: "moved", unit: "tank", tile: { x: 3, y: 4 } } as const;
    const ended = { kind: "endedTurn" } as const;
    const told = (slotIndex: number): SessionEvent => ({
      type: "reviewSummaries",
      slotIndex,
      outcome: "said",
      first: 1,
      last: 2,
      lines: [
        { index: 1, summary: moved },
        { index: 2, summary: ended },
      ],
    });

    const own = after([told(0)], seated(3)).state;
    expect([...own.told]).toEqual([
      [1, moved],
      [2, ended],
    ]);

    const other = after([told(1)], seated(3)).state;
    expect(other.told.size).toBe(0);
  });
});

/** What was already due has run: a board's news has reached the session. */
const settled = () => new Promise((resolve) => setTimeout(resolve, 0));

/** A session over a fake socket and engine, recording what it does. */
/** A board the fake engine was asked for, which the test settles. */
interface AskedOfEngine {
  ticket: number;
  /** The live board asked for, or null for the map only. */
  live: { observation: unknown; index: number } | null;
  /** The view kept, or the map drawn in fog, as asked. */
  isAgain: boolean;
  isUnseen: boolean;
  take(isTaken?: boolean): void;
  end(outcome: BoardOutcome): void;
}

function harness({
  isTaken = true,
  isFogged = false,
}: {
  /** Whether the engine takes each board as it is asked for. */
  isTaken?: boolean;
  isFogged?: boolean;
} = {}) {
  const sent: (PlayerCommand | ReviewRequest)[] = [];
  const calls: string[] = [];
  /** The day of each board put on as live, in the order it went on. */
  const liveDays: number[] = [];
  /** The number of each action handed to the engine, in order. */
  const liveIndices: number[] = [];
  /** What each moment of a reading was shown with. */
  const shown: unknown[] = [];
  /** Boards asked for, actions handed over and readings left, in order. */
  const sequence: string[] = [];
  /** The board each step of a reading named, in order. */
  const tickets: number[] = [];
  /** Whether the engine refuses a step of a reading, as one for a board replaced. */
  let refuses = false;
  /** The boards asked for, in order, numbered on from 1. */
  const boards: AskedOfEngine[] = [];
  /** An error the engine throws as a board is asked for, if any. */
  let throws: Error | null = null;
  const askBoard = (
    live: AskedOfEngine["live"],
    isAgain: boolean,
    isUnseen: boolean,
  ): BoardHandle => {
    sequence.push("askBoard");
    if (throws) throw throws;
    const ticket = boards.length + 2;
    let take!: (isTaken: boolean) => void;
    let end!: (outcome: BoardOutcome) => void;
    const accepted = new Promise<boolean>((resolve) => (take = resolve));
    const outcome = new Promise<BoardOutcome>((resolve) => (end = resolve));
    boards.push({ ticket, live, isAgain, isUnseen, take: (taken = true) => take(taken), end });
    if (isTaken) take(true);
    return { ticket, accepted, outcome };
  };
  /** Whether a step is taken, recorded as the engine would take it, at once. */
  const reviewStep = (name: string, ticket: number) => {
    tickets.push(ticket);
    if (refuses) return false;
    calls.push(name);
    return true;
  };
  const refused = () =>
    Promise.reject(new Error("The review step was for a board no longer asked for"));
  let isOpen = true;
  /** How many of the seeks sent the host has answered, in order, or will not. */
  let answered = 0;
  const seeksSent = () =>
    sent.filter((message): message is ReviewSeekRequest => message.type === "reviewSeek");
  const engine: SessionEngine = {
    claimBoard: () => void calls.push("claim"),
    loadLiveMatch: (_board, _map, _players, observation, index, keepView = false) =>
      askBoard({ observation, index }, keepView, false),
    loadMatchMap: (_board, _map, _players, isUnseen = false) => askBoard(null, false, isUnseen),
    applyLiveTransition: async (_board, index, transition) => {
      calls.push("applyLive");
      sequence.push("applyLive");
      liveIndices.push(index);
      liveDays.push(transition.post.turn.day);
    },
    applyReviewState: (_board, ticket, transition) => {
      if (!reviewStep("applyReview", ticket)) return refused();
      shown.push(transition);
      return Promise.resolve();
    },
    enterBoardReview: (_board, ticket) =>
      reviewStep("enterReview", ticket) ? Promise.resolve() : refused(),
    exitBoardReview: (_board, ticket) => {
      sequence.push("exitReview");
      return reviewStep("exitReview", ticket) ? Promise.resolve() : refused();
    },
    rejectPendingCommand: async () => void calls.push("reject"),
  };
  const session = new MatchSession(engine, { matchId: "m" } as MatchBoardKey, {
    players: [],
    isFogged,
  });
  const announce = vi.fn();
  session.bind({
    send: (message) => {
      if (!isOpen) return false;
      sent.push(message);
      return true;
    },
    closeMenus: () => calls.push("closeMenus"),
    announce,
  });
  return {
    session,
    sent,
    calls,
    liveDays,
    liveIndices,
    shown,
    tickets,
    sequence,
    boards,
    refuse() {
      refuses = true;
    },
    /** The engine throws as the next board is asked for. */
    throwOnAsk(error: Error | null) {
      throws = error;
    },
    /** The board asked for last fails, as the engine says once it is laid. */
    async failBoard(reason = "no board") {
      boards.at(-1)!.end({ kind: "failed", reason });
      await settled();
    },
    /** The board asked for last is taken by the engine. */
    async takeBoard() {
      boards.at(-1)!.take();
      await settled();
    },
    announce,
    asked: (type: string) => sent.filter((message) => message.type === type),
    /** The seek numbers sent, in order. */
    seekIds: () => seeksSent().map((message) => message.seek),
    /**
     * Answer a seek as the host would: the oldest sent and not yet answered,
     * or the one numbered `seek`.
     */
    answer(fields: Omit<ReviewStateMessage, "type" | "seek">, seek?: number) {
      const id = seek ?? seeksSent()[answered++]?.seek ?? -1;
      session.receive({ type: "reviewState", ...fields, seek: id });
    },
    /** The socket closing, before the page has heard that it closed. */
    closing() {
      isOpen = false;
    },
    close() {
      isOpen = false;
      // A socket that closed answers none of what it was asked.
      answered = seeksSent().length;
      session.setSocket("disconnected", null);
    },
    open() {
      isOpen = true;
      session.setSocket("connected", null);
    },
  };
}

/** Connect `run` as seat 0 to a match `length` boundaries long, on its newest board. */
async function connect(run: ReturnType<typeof harness>, length: number) {
  run.open();
  run.session.receive(opening(board(), length - 1));
  run.session.receive({ type: "connected", slotIndex: 0 });
  run.session.receive({
    type: "reviewOutline",
    boundaries: Array.from({ length }, (_, index) => boundary(1, index === 0 ? null : 0, 0)),
  });
  // The engine takes the board, and the keys are free.
  await settled();
}

describe("a match session over its socket", () => {
  it("asks for the outline once a connection, however many actions land", async () => {
    const run = harness();
    await connect(run, 1);
    for (let index = 1; index <= 40; index += 1) run.session.receive(update(index));
    expect(run.asked("reviewOutline")).toHaveLength(1);
    expect(run.session.getState().outline).toHaveLength(41);
    expect(run.calls.filter((call) => call === "applyLive")).toHaveLength(40);
  });

  it("asks again after a missed action, and once the next connection opens", async () => {
    const run = harness();
    await connect(run, 1);
    run.session.receive(update(1));
    run.session.receive(update(3));
    expect(run.asked("reviewOutline")).toHaveLength(2);

    run.close();
    await connect(run, 4);
    expect(run.asked("reviewOutline")).toHaveLength(3);
  });

  it("joining late, asks the host for the day's lines it was not open for", async () => {
    const run = harness();
    await connect(run, 4);
    expect(run.asked("reviewSummaries")).toEqual([{ type: "reviewSummaries", first: 1, last: 3 }]);
  });

  it("holds a step until the outline comes, then takes it", async () => {
    const run = harness();
    run.open();
    run.session.receive(opening());
    await settled();
    run.session.receive({ type: "connected", slotIndex: 0 });
    // The outline asked on connecting has not come back.
    run.session.step("action", -1);
    expect(run.calls).toEqual(["closeMenus", "enterReview"]);
    expect(isBusy(run.session.getState().review)).toBe(true);
    expect(run.asked("reviewSeek")).toEqual([]);

    run.session.receive({
      type: "reviewOutline",
      boundaries: [boundary(1, null, 0), boundary(1, 0, 0), boundary(1, 0, 0)],
    });
    expect(run.asked("reviewSeek")).toMatchObject([{ type: "reviewSeek", index: 1 }]);
  });

  it("keeps a live board in play for a step with nowhere to go", async () => {
    const run = harness();
    await connect(run, 1);
    run.session.step("action", -1);
    run.session.step("turn", -1);
    expect(run.session.getState().review).toEqual({ phase: "live", returnDay: null });
    expect(run.calls).not.toContain("enterReview");
    expect(run.asked("reviewSeek")).toEqual([]);
  });

  it("gives the board back when the outline a step waited for has nowhere to take it", async () => {
    const run = harness();
    run.open();
    run.session.receive(opening());
    await settled();
    run.session.receive({ type: "connected", slotIndex: 0 });
    run.session.step("action", -1);
    expect(run.session.getState().review.phase).toBe("entering");

    // Nobody has played the match yet: the outline is the opening alone.
    run.session.receive({ type: "reviewOutline", boundaries: [boundary(1, null, 0)] });
    expect(run.session.getState().review.phase).toBe("live");
    // The engine puts the newest live board it holds back on: the page
    // sends none of its own.
    expect(run.calls.at(-1)).toBe("exitReview");
    expect(run.asked("reviewSeek")).toEqual([]);
  });

  it("keeps a live board in play for a step whose outline could not be asked", async () => {
    const run = harness();
    run.open();
    run.session.receive(opening());
    await settled();
    run.closing();
    run.session.receive({ type: "connected", slotIndex: 0 });
    run.session.step("action", -1);
    const state = run.session.getState();
    expect(state.review.phase).toBe("live");
    expect(state.reviewError).toBe(REVIEW_UNREACHABLE);
    expect(run.calls).not.toContain("enterReview");
  });

  it("gives the board back when a held step's seek could not leave", async () => {
    const run = harness();
    run.open();
    run.session.receive(opening(board(), 2));
    await settled();
    run.session.receive({ type: "connected", slotIndex: 0 });
    run.session.step("action", -1);
    expect(run.session.getState().review.phase).toBe("entering");

    // The outline comes as the socket closes, before the page has heard it.
    run.closing();
    run.session.receive({
      type: "reviewOutline",
      boundaries: [boundary(1, null, 0), boundary(1, 0, 0), boundary(1, 0, 0)],
    });
    const state = run.session.getState();
    expect(state.review.phase).toBe("live");
    expect(state.reviewError).toBe(REVIEW_UNREACHABLE);
    expect(isReviewBusy(state)).toBe(false);
    // The engine puts the newest live board it holds back on: the page
    // sends none of its own.
    expect(run.calls.at(-1)).toBe("exitReview");
    expect(run.asked("reviewSeek")).toEqual([]);
  });

  it("keeps the moment on the board, and the keys free, when a held step's seek could not leave", async () => {
    const run = harness();
    await connect(run, 3);
    run.session.seek({ index: 1, isScrub: false });
    run.answer({ index: 1, latestIndex: 2, observation: board(), transition: null });
    // An action missed while reading has the outline asked again, and the
    // next step waits for it.
    run.session.receive(update(4));
    run.session.step("action", -1);
    expect(run.session.getState().review).toMatchObject({ phase: "reading", isBusy: true });

    run.closing();
    run.session.receive({
      type: "reviewOutline",
      boundaries: Array.from({ length: 5 }, (_, index) => boundary(1, index === 0 ? null : 0, 0)),
    });
    const state = run.session.getState();
    expect(state.review).toMatchObject({
      phase: "reading",
      position: { index: 1 },
      isBusy: false,
      heldStep: null,
    });
    expect(state.reviewError).toBe(REVIEW_UNREACHABLE);
    expect(isReviewBusy(state)).toBe(false);
  });

  it("gives the board back when a drag past a held step could not leave", async () => {
    const run = harness();
    await connect(run, 3);
    // An action missed has the outline asked again, and a step waits for it.
    run.session.receive(update(4));
    run.session.step("action", -1);
    expect(run.session.getState().review).toMatchObject({ phase: "entering", isBusy: true });

    run.closing();
    run.session.scrub(1);
    const state = run.session.getState();
    expect(state.review.phase).toBe("live");
    expect(state.reviewError).toBe(REVIEW_UNREACHABLE);
    expect(isReviewBusy(state)).toBe(false);
    // The engine puts the newest live board it holds back on: the page
    // sends none of its own.
    expect(run.calls.at(-1)).toBe("exitReview");
  });

  it("drops a reading the connection took, and gives the engine the board back", async () => {
    const run = harness();
    await connect(run, 3);
    run.session.seek({ index: 1, isScrub: false });
    expect(run.session.getState().review.phase).not.toBe("live");
    run.close();
    const state = run.session.getState();
    expect(state.review.phase).toBe("live");
    expect(run.calls.at(-1)).toBe("exitReview");

    // The next connection reads afresh: a step goes out, not one left over.
    await connect(run, 3);
    run.session.step("action", -1);
    expect(run.asked("reviewSeek").at(-1)).toMatchObject({ type: "reviewSeek", index: 1 });
  });

  it("says a question it could not put, and keeps a live board in play", async () => {
    const run = harness();
    await connect(run, 3);
    run.close();
    run.session.seek({ index: 1, isScrub: false });
    expect(run.session.getState().reviewError).toBe(REVIEW_UNREACHABLE);
    expect(run.session.getState().review.phase).toBe("live");

    // The socket closing, before the page has heard it close.
    await connect(run, 3);
    run.closing();
    run.session.step("action", -1);
    expect(run.session.getState().review.phase).toBe("live");
    expect(run.calls).not.toContain("enterReview");

    // A reading already open stays on its moment, and says why.
    run.open();
    run.session.seek({ index: 1, isScrub: false });
    run.answer({ index: 1, latestIndex: 2, observation: board(), transition: null });
    run.closing();
    run.session.seek({ index: 0, isScrub: false });
    const state = run.session.getState();
    expect(state.review).toMatchObject({ phase: "reading", position: { index: 1 } });
    expect(state.reviewError).toBe(REVIEW_UNREACHABLE);
  });

  it("hands the engine each action with its number, and holds none back itself", async () => {
    const run = harness();
    run.open();
    run.session.receive(opening());
    await settled();
    run.session.receive({ type: "connected", slotIndex: 0 });
    run.session.receive(update(1));
    expect(run.calls).toEqual(["applyLive"]);
    expect(run.liveIndices).toEqual([1]);

    // A board sent afresh asks the engine nothing of the session: the page
    // loads it, numbered where it stands.
    const watcher = harness();
    watcher.open();
    watcher.session.receive(opening(null));
    expect(watcher.calls).toEqual([]);
  });

  it("leaves the board put back to the engine, even with an action landing on the way back", async () => {
    const run = harness();
    await connect(run, 3);
    run.session.seek({ index: 1, isScrub: false });
    run.answer({
      index: 1,
      latestIndex: 2,
      observation: board(1),
      transition: null,
    });
    run.session.seek({ index: null, isScrub: false });
    run.answer({
      index: 2,
      latestIndex: 2,
      observation: board(2),
      transition: null,
    });
    // The engine is still leaving the reading as the next action lands. One
    // the board already holds, sent again, is not put on it.
    run.session.receive(update(2, { post: board(9) }));
    run.session.receive(update(3, { post: board(3) }));
    // The way back asks the engine to play what it holds and puts no board
    // of the page's on: the action that landed on the way goes by its
    // number, after it, and none twice.
    expect(run.calls.slice(-2)).toEqual(["exitReview", "applyLive"]);
    expect(run.liveDays).toEqual([3]);
    expect(run.liveIndices).toEqual([3]);
  });

  it("asks for a long day's lines one run at a time, each as the last is answered", async () => {
    const run = harness();
    await connect(run, 600);
    // Another action lands before the answer: the run out is not asked again,
    // and the next run waits for its answer.
    run.session.receive(update(600));
    expect(run.asked("reviewSummaries")).toEqual([
      { type: "reviewSummaries", first: 1, last: 256 },
    ]);
    run.session.receive({
      type: "reviewSummaries",
      slotIndex: 0,
      outcome: "said",
      first: 1,
      last: 256,
      lines: [],
    });
    expect(run.asked("reviewSummaries")).toEqual([
      { type: "reviewSummaries", first: 1, last: 256 },
      { type: "reviewSummaries", first: 257, last: 512 },
    ]);
  });

  it("asks again on the next connection for lines the last one never answered", async () => {
    const run = harness();
    await connect(run, 4);
    run.close();
    await connect(run, 4);
    expect(run.asked("reviewSummaries")).toEqual([
      { type: "reviewSummaries", first: 1, last: 3 },
      { type: "reviewSummaries", first: 1, last: 3 },
    ]);
  });

  it("lets a drag begun while a step waits for the outline go where it is dragged", async () => {
    const run = harness();
    await connect(run, 5);
    // A missed action leaves the outline stale, and asked for again.
    run.session.receive(update(7));
    run.session.step("action", -1);
    run.session.scrub(2);
    run.session.receive({
      type: "reviewOutline",
      boundaries: Array.from({ length: 8 }, (_, index) => boundary(1, index === 0 ? null : 0, 0)),
    });
    run.answer({
      index: 2,
      latestIndex: 7,
      observation: board(),
      transition: null,
    });
    expect(run.asked("reviewSeek")).toMatchObject([{ type: "reviewSeek", index: 2 }]);
  });

  it("shows a scrubbed answer as a position, not as the action played", async () => {
    const run = harness();
    await connect(run, 4);
    run.session.scrub(2);
    run.answer({
      index: 2,
      latestIndex: 3,
      observation: board(1),
      transition: { post: board(1), events: POWER },
    });
    expect(run.shown).toEqual([{ post: board(1), events: [] }]);
    expect(run.session.getState().seen.size).toBe(0);
  });

  it("tells its listeners once for each frame, after all the frame set going", async () => {
    const run = harness();
    run.open();
    run.session.receive(opening());
    await settled();
    const heard: string[] = [];
    run.session.store.subscribe((state) => heard.push(state.outlineStatus));
    // The frame asks for the outline, which is itself an event.
    run.session.receive({ type: "connected", slotIndex: 0 });
    expect(heard).toEqual(["asked"]);
  });

  it("publishes a frame that sets several events going once, as they left it", async () => {
    const run = harness();
    run.open();
    run.session.receive(opening());
    await settled();
    run.session.receive({ type: "connected", slotIndex: 0 });
    run.session.step("action", -1);
    const heard: MatchSessionState[] = [];
    run.session.store.subscribe((state) => heard.push(state));
    // The outline lets the held step go: it is dropped, and its seek sent.
    run.session.receive({
      type: "reviewOutline",
      boundaries: [boundary(1, null, 0), boundary(1, 0, 0), boundary(1, 0, 0)],
    });
    expect(heard).toHaveLength(1);
    expect(heard[0]).toBe(run.session.getState());
    expect(heard[0]?.review).toMatchObject({ phase: "entering", heldStep: null, isBusy: true });
  });

  it("publishes a refused seek once, with the seek let go and the refusal both", async () => {
    const run = harness();
    await connect(run, 3);
    run.session.seek({ index: 1, isScrub: false });
    run.answer({ index: 1, latestIndex: 2, observation: board(), transition: null });
    run.session.seek({ index: 0, isScrub: false });
    const heard: MatchSessionState[] = [];
    run.session.store.subscribe((state) => heard.push(state));
    run.session.receive({
      type: "reviewFailed",
      request: "reviewSeek",
      reason: "failed",
      seek: run.seekIds()[1],
    });
    expect(heard).toHaveLength(1);
    expect(heard[0]).toBe(run.session.getState());
    expect(heard[0]?.review).toMatchObject({ phase: "reading", isSeeking: false, isBusy: false });
    expect(heard[0]?.reviewError).toBe(REVIEW_FAILED_WORDS);
  });

  it("publishes a seek from a live board once, already waited on", async () => {
    const run = harness();
    await connect(run, 3);
    const heard: MatchSessionState[] = [];
    run.session.store.subscribe((state) => heard.push(state));
    run.session.seek({ index: 1, isScrub: false });
    expect(heard).toHaveLength(1);
    expect(heard[0]).toBe(run.session.getState());
    expect(heard[0]?.review).toMatchObject({ phase: "entering", isSeeking: true, isBusy: true });
    expect(isReviewBusy(heard[0]!)).toBe(true);
  });

  it("puts no action on the board twice, counting from the board it opened on", () => {
    const run = harness();
    run.open();
    run.session.receive(opening(board(), 3));
    run.session.receive({ type: "connected", slotIndex: 0 });
    // The board holds the first three actions already.
    run.session.receive(update(3));
    run.session.receive(update(4, { post: board(2) }));
    run.session.receive(update(4, { post: board(3) }));
    expect(run.liveDays).toEqual([2]);
    expect(run.session.getState().liveIndex).toBe(4);
  });

  it("drives the engine in the order the frames came", async () => {
    const run = harness();
    await connect(run, 2);
    run.session.seek({ index: 0, isScrub: false });
    run.session.receive(update(2));
    run.answer({
      index: 0,
      latestIndex: 2,
      observation: board(),
      transition: null,
    });
    run.session.receive({ type: "error", message: "no" });
    expect(run.calls).toEqual(["closeMenus", "enterReview", "applyLive", "applyReview", "reject"]);
  });

  it("sends an order only on the seat's own turn, once", async () => {
    const run = harness();
    await connect(run, 1);
    expect(run.session.endTurn()).toBe(true);
    expect(run.session.endTurn()).toBe(false);
    run.session.receive(update(1, { active: 1 }));
    expect(run.session.endTurn()).toBe(false);
    expect(run.asked("endTurn")).toHaveLength(1);
  });
});
