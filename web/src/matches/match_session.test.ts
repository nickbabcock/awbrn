import { describe, expect, it, vi } from "vitest";
import { shallow } from "zustand/vanilla/shallow";
import type { Observation, ObservedEvent } from "#/wasm/awbrn_server.js";
import type { ReviewArrival } from "./match_protocol.ts";
import type { MatchArmy } from "./match_armies.ts";
import { matchConnection } from "./match_websocket.ts";
import { SEEK_GAP_MS } from "./match_session.ts";
import { REVIEW_FAILED_WORDS } from "./match_review.ts";
import {
  board,
  boundary,
  connect,
  harness,
  opening,
  settled,
  update,
  type Run,
} from "./session_harness.ts";
import {
  FOG_REVIEW_WORDS,
  createInitialSession,
  boardFailure,
  boardToLoad,
  hasBoard,
  isConnected,
  isReading,
  isReviewBusy,
  isReviewOffline,
  isTurnCameInReview,
  reduceSession,
  reviewTotal,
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

/** A power going up, which every log line says. */
const POWER: ObservedEvent[] = [
  { type: "public-event", kind: "power-activated" } as unknown as ObservedEvent,
];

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
      boundaries: Array.from({ length }, (_, index) => boundary(1, index === 0 ? null : 1, 0)),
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
        arrival: { kind: "jump", observation: board() },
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
      [update(2, { post: board(1, [{ status: "resigned", power: "cop" }, {}]) })],
      still,
    ).state;
    expect(done.pending).toEqual({ endTurn: false, resign: false, power: undefined });
  });
});

describe("the action that began the turn", () => {
  const passes = (index: number, active: number, day = 1) =>
    update(index, { active, post: board(day) });

  it("moves on as the turn passes, and with no other action", () => {
    const start = after([opening()]).state;
    expect(start.turnBegan).toBe(0);
    const theirs = after([passes(1, 0), passes(2, 1), passes(3, 1)], start).state;
    expect(theirs.turnBegan).toBe(2);
    expect(after([passes(4, 0, 2), passes(5, 0, 2)], theirs).state.turnBegan).toBe(4);
  });

  it("is the one that skipped every other seat back to the same one", () => {
    const { state } = after([passes(1, 0), passes(2, 0, 2)], after([opening()]).state);
    expect(state.turnBegan).toBe(2);
  });

  it("is where a reconnect's board or a handoff's stands, which shows the turn", () => {
    const { state } = after([passes(1, 1), opening(board(2), 9)], after([opening()]).state);
    expect(state.turnBegan).toBe(9);
  });

  it("moves on behind a reading, which the way back must catch up on", () => {
    const { state } = after([passes(1, 1), passes(2, 0, 2)], reading(seated(1), 0));
    expect(state.turnBegan).toBe(2);
  });
});

describe("a match that is over", () => {
  it("is on nobody's turn, with no clock, whatever its last action left", () => {
    const { state } = after([
      opening(),
      { type: "connected", slotIndex: 0 },
      { type: "matchOver", results: { seats: [] } } as unknown as SessionEvent,
    ]);
    expect(state.activeSlot).toBe(0);
    expect(pageSlice(state)).toMatchObject({ activeSlot: null, clock: null });
  });
});

describe("the frames that open a connection", () => {
  it("open on the board, its turn and its falls", () => {
    const { state } = after([opening(board(3, [{ status: "timed-out" }, {}]))]);
    expect(state.livePost?.turn.day).toBe(3);
    expect(state.activeSlot).toBe(0);
    expect(state.falls.get(0)).toEqual({ day: null, reason: "Timed out" });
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
    arrival: observation === null ? null : { kind: "jump", observation },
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
    ["returning", "answered", "live", ["exitReading", "sayReview", "settleSeek"]],
    ["returningBare", "answered", "live", ["exitReading", "sayReview", "settleSeek"]],
    ["live", "fogged", "live", ["settleSeek"]],
    ["entering", "fogged", "entering", ["resetSeeks"]],
    ["reading", "fogged", "reading", ["resetSeeks"]],
    ["returning", "fogged", "reading", ["resetSeeks"]],
    ["returningBare", "fogged", "entering", ["resetSeeks"]],
    ["live", "refused", "live", []],
    ["entering", "refused", "live", ["exitReading", "sayReview"]],
    ["reading", "refused", "reading", []],
    ["returning", "refused", "live", ["exitReading", "sayReview"]],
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

  it("counts a reading that comes back to live as a return, and one a drop ended as none", () => {
    const out = returning();
    expect(reduceSession(out, events.answered).state.reviewReturns).toBe(out.reviewReturns + 1);
    expect(reduceSession(out, events.dropped).state.reviewReturns).toBe(out.reviewReturns);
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
    expect(state.review).toEqual({ phase: "live" });
    expect(effects.map((effect) => effect.type)).toEqual([
      "exitReading",
      "sayReview",
      "settleSeek",
    ]);
  });

  /** The way back asked as a step onto action `lands`, answered with action `index` played. */
  const stepAnswer = (index: number, lands: number) =>
    ({
      type: "reviewState",
      seek: 1,
      index,
      latestIndex: index,
      arrival: { kind: "step", transition: { post: board(5), events: [] } },
      isScrub: false,
      lands,
    }) satisfies SessionEvent;
  const back = { type: "sayReview", saying: { kind: "back", turn: null } } as const;

  it("lands on the newest action when the way back was a step onto it", () => {
    // The board stands on moment 0; the step plays action 1 out.
    const landing = stepAnswer(1, 1);
    const { state, effects } = reduceSession(returning(), landing);
    expect(state.review).toEqual({ phase: "live" });
    expect(state.livePost).toEqual(board(5));
    // Said once, as it lands, with the action it plays.
    expect(effects).toEqual([
      { type: "landReading", ticket: 1, transition: landing.arrival.transition },
      { type: "sayReview", saying: { kind: "landed", index: 1 } },
      { type: "settleSeek", seek: 1 },
    ]);
    // A jump back plays nothing out, lands on no action, and says the way back.
    const jump = reduceSession(returning(), { ...landing, isScrub: true });
    expect(jump.state.review).toEqual({ phase: "live" });
    expect(jump.effects).toEqual([
      { type: "exitReading", ticket: 1 },
      back,
      { type: "settleSeek", seek: 1 },
    ]);
  });

  it("jumps, playing nothing twice, when the board already shows the moment a step would land on", () => {
    // The board stands on moment 0, as a drag let go at the end leaves it.
    const { state, effects } = reduceSession(returning(), stepAnswer(0, 0));
    expect(state.review).toEqual({ phase: "live" });
    expect(effects).toEqual([
      { type: "exitReading", ticket: 1 },
      back,
      { type: "settleSeek", seek: 1 },
    ]);
  });

  it("jumps when an action landed while the step onto the newest was out", () => {
    // The step expected action 1; the host answers with action 2, the newest by then.
    const { state, effects } = reduceSession(returning(), stepAnswer(2, 1));
    expect(state.review).toEqual({ phase: "live" });
    expect(effects).toEqual([
      { type: "exitReading", ticket: 1 },
      back,
      { type: "settleSeek", seek: 1 },
    ]);
  });

  it("jumps for an answer it did not ask for, though the board stands just before it", () => {
    // Asked from the newest moment, 0; action 1 landed meanwhile and is what
    // comes back. It is the live match's, not the step's.
    const { state, effects } = reduceSession(returning(), stepAnswer(1, 0));
    expect(state.review).toEqual({ phase: "live" });
    expect(effects).toEqual([
      { type: "exitReading", ticket: 1 },
      back,
      { type: "settleSeek", seek: 1 },
    ]);
  });

  it("lets go of a step held for the outline when the viewer leaves", () => {
    const held = after([events.held], entering()).state;
    expect(held.review).toMatchObject({ phase: "entering", heldStep: { delta: -1 } });
    const { state } = after([events.back], held);
    expect(state.review).toMatchObject({ phase: "returning", heldStep: null });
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
    // One let go for somebody signed out did not fail: signing in tries a first.
    const connecting: SessionEvent = { type: "socket", status: "connecting", stopped: null };
    expect(status([{ type: "socket", status: "disabled", stopped: null }, connecting])).toBe(
      "connecting",
    );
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
    // Signed out under the page: its socket is let go.
    const dropped = after(
      [{ type: "socket", status: "disabled", stopped: null }],
      reading(seated(4), 3),
    );
    expect(dropped.effects.map((effect) => effect.type)).toEqual(["resetSeeks", "exitReading"]);
    // A close said after it, and a stop, ask nothing more.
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

  it("fails a board that opened and could not be set up as one that never opened", () => {
    const opened = after([ended(1, { kind: "opened" })], seated(3)).state;
    expect(hasBoard(opened)).toBe(true);
    const { state, effects } = after([ended(1, { kind: "broken", words: "no seat" })], opened);
    expect(boardFailure(state)).toEqual({ status: "failed", words: "no seat", hasOpened: true });
    expect(hasBoard(state)).toBe(false);
    expect(effects).toEqual([]);
    // Try again asks for the live board afresh: nothing is on screen to
    // keep the view of.
    expect(after([reloading], state).effects).toMatchObject([{ type: "askBoard", isAgain: false }]);
  });

  it("ends a reading, which has no board left to hand back to", () => {
    const { state, effects } = after([failed], reading(seated(3), 2));
    expect(state.review).toEqual({ phase: "live" });
    expect(boardFailure(state)).toEqual({ status: "failed", words: "no board", hasOpened: false });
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
    expect(isReviewOffline(down)).toBe(true);

    const again = after([reloading, asked(2)], down).state;
    expect(boardFailure(again)).toBeNull();
    expect(hasBoard(again)).toBe(false);
    expect(isReviewOffline(again)).toBe(true);
    expect(reduceSession(again, { type: "readingBegun" }).state).toBe(again);

    const open = after([taken(2)], again).state;
    expect(hasBoard(open)).toBe(true);
    expect(isReviewOffline(open)).toBe(false);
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
    expect(boardFailure(state)?.words).toBe("no worker");
    expect(state.boardAsk).toMatchObject({ ticket: 2, outcome: "refused", shown: null });
  });

  it("waits for the first board before any reading, as the page says it is loading", () => {
    const open = after([OPENED, { type: "connected", slotIndex: 0 }]).state;
    expect(open.boardLoad).toEqual({ status: "waiting" });
    expect(hasBoard(open)).toBe(false);
    expect(isReviewOffline(open)).toBe(true);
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
    run.answer({ index: 1, latestIndex: 2, arrival: { kind: "jump", observation: board(1) } });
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

  it("says a board that failed after it opened as failing, and asks for it afresh on Try again", async () => {
    const run = harness();
    await connect(run, 3);
    const [opened] = run.boards;
    opened!.end({ kind: "opened" });
    await settled();
    expect(hasBoard(run.session.getState())).toBe(true);
    opened!.breaks("no seat");
    await settled();
    expect(boardFailure(run.session.store.getState())).toEqual({
      status: "failed",
      words: "no seat",
      hasOpened: true,
    });
    run.session.reloadBoard();
    expect(run.boards.map(({ isAgain }) => isAgain)).toEqual([false, false]);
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
    expect(boardFailure(state)?.words).toBe("engine gone");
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
    run.answer(
      { index: 1, latestIndex: 2, arrival: { kind: "jump", observation: board(7) } },
      dropped,
    );
    run.session.receive({
      type: "reviewFailed",
      request: "reviewSeek",
      reason: "refused",
      seek: dropped,
    });
    expect(run.shown).toEqual([]);
    expect(run.session.getState().review).toMatchObject({ phase: "entering", isBusy: true });
    expect(run.session.getState().reviewError).toBeNull();

    run.answer(
      { index: 0, latestIndex: 2, arrival: { kind: "jump", observation: board(1) } },
      current,
    );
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
    run.answer(
      { index: 2, latestIndex: 4, arrival: { kind: "jump", observation: board(2) } },
      next,
    );
    expect(run.shown).toEqual([{ post: board(2), events: [] }]);
    const state = run.session.getState();
    expect(reviewPosition(state.review)).toEqual({ index: 2, total: 4 });
    // The seek before it is taken as lost: nothing is out, and the keys are free.
    expect(isReviewBusy(state)).toBe(false);
    // Its answer, should it come after all, is passed over.
    run.answer(
      { index: 1, latestIndex: 4, arrival: { kind: "jump", observation: board(9) } },
      lost,
    );
    expect(run.shown).toHaveLength(1);
  });

  it("pass over an answer that names no seek out", async () => {
    const run = harness();
    await connect(run, 3);
    run.session.seek({ index: 1, isScrub: false });
    run.answer({ index: 1, latestIndex: 2, arrival: { kind: "jump", observation: board() } }, 999);
    expect(run.shown).toEqual([]);
    expect(isReviewBusy(run.session.getState())).toBe(true);
  });
});

describe("a drag on a quick link", () => {
  it("asks no oftener than the page's gap, and keeps the keys busy meanwhile", async () => {
    const run = harness({ seekGapMs: SEEK_GAP_MS });
    await connect(run, 6);
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    try {
      run.session.scrub(1);
      run.session.scrub(2);
      run.session.scrub(3);
      expect(run.seekIds()).toHaveLength(1);
      expect(isReviewBusy(run.session.getState())).toBe(true);

      vi.advanceTimersByTime(SEEK_GAP_MS);
      expect(run.sent.filter((message) => message.type === "reviewSeek")).toMatchObject([
        { index: 1 },
        { index: 3 },
      ]);
    } finally {
      vi.useRealTimers();
    }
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
      arrival: { kind: "jump", observation: board() },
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
          arrival: { kind: "jump", observation: board() },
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
          arrival: { kind: "step", transition },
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
      { type: "showMoment", ticket: 1, transition, at: null },
      { type: "settleSeek", seek: 1 },
    ]);
  });

  it("lands each route on its board: a step's from its action, a jump's from the answer", () => {
    // Each answer carries its board once, the day it is on telling them apart.
    const answer = (index: number, arrival: ReviewArrival, lands?: number): SessionEvent => ({
      type: "reviewState",
      seek: 1,
      index,
      latestIndex: 3,
      arrival,
      isScrub: false,
      ...(lands === undefined ? {} : { lands }),
    });
    const stepTo = (index: number, lands?: number) =>
      answer(index, { kind: "step", transition: { post: board(index), events: POWER } }, lands);
    const jumpTo = (index: number) => answer(index, { kind: "jump", observation: board(index) });

    // A jump goes to where its action took place; the camera follows a step itself.
    const tile = { x: 4, y: 2 };
    let state: MatchSessionState = {
      ...reading(seated(4), 3),
      told: new Map([1, 2, 3].map((index) => [index, { kind: "waited", unit: null, tile }])),
    };
    const shown: [string, SessionEvent, number, ObservedEvent[]][] = [
      ["a jump back", jumpTo(1), 1, []],
      ["a step forward", stepTo(2), 2, POWER],
      ["a step back", jumpTo(1), 1, []],
      ["a step forward again", stepTo(2), 2, POWER],
    ];
    for (const [route, event, index, events] of shown) {
      const next = after([{ type: "seekAsked", isSent: true }, event], state);
      expect(next.state.readPost, route).toEqual({ index, post: board(index) });
      expect(next.effects, route).toContainEqual({
        type: "showMoment",
        ticket: 1,
        transition: { post: board(index), events },
        at: index === 1 ? tile : null,
      });
      state = next.state;
    }

    // Back to live from 2, by a jump and by a step onto the newest action.
    const backs: [string, SessionEvent, SessionEffect["type"]][] = [
      ["back to live by a jump", jumpTo(3), "exitReading"],
      ["back to live by a step", stepTo(3, 3), "landReading"],
    ];
    for (const [route, event, effect] of backs) {
      const back = after([{ type: "returnAsked", isSent: true }, event], state);
      expect(back.state.review, route).toEqual({ phase: "live" });
      expect(back.state.livePost, route).toEqual(board(3));
      expect(back.effects[0]?.type, route).toBe(effect);
    }
  });

  it("shows a scrubbed moment as a position", () => {
    const read = {
      ...reading(seated(3), 2),
      told: new Map([[1, { kind: "waited", unit: null, tile: { x: 4, y: 2 } } as const]]),
    };
    const { state, effects } = after(
      [
        {
          type: "reviewState",
          seek: 1,
          index: 1,
          latestIndex: 2,
          arrival: { kind: "step", transition: { post: board(2), events: POWER } },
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
      at: null,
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
          arrival: { kind: "jump", observation: live },
          isScrub: false,
        },
      ],
      returning,
    );
    expect(state.review.phase).toBe("live");
    expect(state.review).toEqual({ phase: "live" });
    expect(state.livePost).toBe(live);
    expect(effects.map((effect) => effect.type)).toEqual([
      "exitReading",
      "sayReview",
      "settleSeek",
    ]);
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
          arrival: null,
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
    expect(state.review).toEqual({ phase: "live" });
    expect(effects.map((effect) => effect.type)).toEqual(["exitReading", "sayReview"]);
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
  it("are the shown turn's unsaid ones, once each, and none for a fogged watcher", () => {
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

  it("pass over the viewer's own turn, live, for the one before it", () => {
    const outline: SessionEvent = {
      type: "reviewOutline",
      boundaries: [null, 1, 1, 0, 0].map((acting) => boundary(1, acting, 0)),
    };
    const live = after([outline], seated(5)).state;
    expect(summariesQuestion(live)).toEqual({ first: 1, last: 2 });
    // Reading back into their own turn asks for that one.
    const read = after(
      [
        { type: "readingBegun" },
        { type: "seekAsked", isSent: true },
        {
          type: "reviewState",
          seek: 1,
          index: 4,
          latestIndex: 4,
          arrival: { kind: "jump", observation: board() },
          isScrub: false,
        },
      ],
      live,
    ).state;
    expect(summariesQuestion(read)).toEqual({ first: 3, last: 4 });
  });

  it("include one read back without the board before it, until the host says it", () => {
    const power = { kind: "usedPower", name: null, level: null } as const;
    const moment = (seek: number, index: number): SessionEvent => ({
      type: "reviewState",
      seek,
      index,
      latestIndex: 3,
      arrival: { kind: "step", transition: { post: board(), events: POWER } },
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

  it("joining late, asks the host for the last turn's lines, and goes to where they were", async () => {
    const run = harness();
    await connect(run, 4);
    expect(run.asked("reviewSummaries")).toEqual([{ type: "reviewSummaries", first: 1, last: 3 }]);

    // A jump to one of them takes the camera to it.
    const tile = { x: 3, y: 4 };
    run.session.receive({
      type: "reviewSummaries",
      slotIndex: 0,
      outcome: "said",
      first: 1,
      last: 3,
      lines: [{ index: 1, summary: { kind: "waited", unit: "tank", tile } }],
    });
    run.session.seek({ index: 1, isScrub: false });
    run.answer({ index: 1, latestIndex: 3, arrival: { kind: "jump", observation: board() } });
    expect(run.cameras).toEqual([tile]);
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
    expect(run.session.getState().review).toEqual({ phase: "live" });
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
    run.answer({ index: 1, latestIndex: 2, arrival: { kind: "jump", observation: board() } });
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
    run.answer({ index: 1, latestIndex: 2, arrival: { kind: "jump", observation: board() } });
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
      arrival: { kind: "jump", observation: board(1) },
    });
    run.session.seek({ index: null, isScrub: false });
    run.answer({
      index: 2,
      latestIndex: 2,
      arrival: { kind: "jump", observation: board(2) },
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

  it("ends a reading with the step forward that reaches the newest moment, played out", async () => {
    const run = harness();
    await connect(run, 3);
    run.session.step("action", -1);
    run.answer({ index: 1, latestIndex: 2, arrival: { kind: "jump", observation: board(1) } });
    // From the moment before the newest, the next step is the way back.
    run.session.step("action", 1);
    expect(run.asked("reviewSeek").at(-1)).toMatchObject({ index: null });
    const step = { post: board(2), events: [] };
    run.answer({ index: 2, latestIndex: 2, arrival: { kind: "step", transition: step } });
    expect(run.session.getState().review).toEqual({ phase: "live" });
    expect(run.calls.at(-1)).toBe("landReview");
    expect(run.sayings).toEqual([{ kind: "landed", index: 2 }]);
    expect(run.shown.at(-1)).toEqual(step);
  });

  it.each([
    [
      "the next turn, with no turn after the moment read",
      () => (run: Run) => run.session.step("turn", 1),
    ],
    ["the newest line of the log", () => (run: Run) => run.session.readLine(2)],
  ])("takes %s as the way back too", async (_name, press) => {
    const run = harness();
    await connect(run, 3);
    run.session.step("action", -1);
    run.answer({ index: 1, latestIndex: 2, arrival: { kind: "jump", observation: board(1) } });
    press()(run);
    expect(run.asked("reviewSeek").at(-1)).toMatchObject({ index: null });
    expect(run.session.getState().review.phase).toBe("returning");
  });

  it("sends the way back at once, in place of the steps still out, and passes over their answers", async () => {
    const run = harness();
    await connect(run, 6);
    run.session.step("action", -1);
    run.session.step("action", -1);
    const [first] = run.seekIds();
    run.session.returnToLive();
    // Not held behind the step still out: it goes now.
    const back = run.asked("reviewSeek").at(-1)!;
    const backSeek = run.seekIds().at(-1);
    expect(back).toMatchObject({ index: null });
    expect(run.session.getState().review.phase).toBe("returning");
    // The step's answer, when it comes, is not shown.
    run.answer(
      { index: 4, latestIndex: 5, arrival: { kind: "jump", observation: board(4) } },
      first,
    );
    expect(run.shown).toEqual([]);
    run.answer(
      { index: 5, latestIndex: 5, arrival: { kind: "jump", observation: board(5) } },
      backSeek,
    );
    expect(run.session.getState().review).toEqual({ phase: "live" });
    expect(run.calls.at(-1)).toBe("exitReview");
  });

  it("lets go of a step held for the outline when the viewer leaves before it comes", async () => {
    const run = harness();
    await connect(run, 3);
    // A missed action leaves the outline stale, and asked for again.
    run.session.receive(update(4));
    run.session.step("action", -1);
    expect(run.session.getState().review).toMatchObject({ heldStep: { delta: -1 } });
    run.session.returnToLive();
    run.session.receive({
      type: "reviewOutline",
      boundaries: Array.from({ length: 5 }, (_, index) => boundary(1, index === 0 ? null : 0, 0)),
    });
    // The held step never goes: the only seek out is the way back.
    expect(run.asked("reviewSeek")).toMatchObject([{ index: null }]);
  });

  it("counts a step pressed while a step onto the newest is out from that newest action", async () => {
    const run = harness();
    await connect(run, 5);
    run.session.step("action", -1);
    run.answer({ index: 3, latestIndex: 4, arrival: { kind: "jump", observation: board(3) } });
    // Next, then Previous before its answer: one forward and one back.
    run.session.step("action", 1);
    run.session.step("action", -1);
    const step = { post: board(4), events: [] };
    run.answer({ index: 4, latestIndex: 4, arrival: { kind: "step", transition: step } });
    expect(run.asked("reviewSeek").at(-1)).toMatchObject({ index: 3 });
  });

  it("takes a step forward held for the outline onto the newest moment as the way back", async () => {
    const run = harness();
    await connect(run, 5);
    run.session.step("action", -1);
    run.answer({ index: 3, latestIndex: 4, arrival: { kind: "jump", observation: board(3) } });
    // A connection come back asks for the outline again; the step waits on it.
    run.session.receive({ type: "connected", slotIndex: 0 });
    run.session.step("action", 1);
    expect(run.session.getState().review).toMatchObject({ heldStep: { delta: 1 } });
    run.session.receive({
      type: "reviewOutline",
      boundaries: Array.from({ length: 5 }, (_, index) => boundary(1, index === 0 ? null : 0, 0)),
    });
    expect(run.asked("reviewSeek").at(-1)).toMatchObject({ index: null });
    const step = { post: board(4), events: [] };
    run.answer({ index: 4, latestIndex: 4, arrival: { kind: "step", transition: step } });
    expect(run.session.getState().review).toEqual({ phase: "live" });
    expect(run.sayings).toEqual([{ kind: "landed", index: 4 }]);
    expect(run.shown.at(-1)).toEqual(step);
  });

  it("lets a drag go at the end as a step onto the newest action, never showing it on the way", async () => {
    const run = harness();
    await connect(run, 4);
    run.session.scrub(2);
    run.answer({ index: 2, latestIndex: 3, arrival: { kind: "jump", observation: board(2) } });
    // The end of the scrubber is live: crossing it asks nothing.
    run.session.scrub(3);
    expect(run.asked("reviewSeek")).toHaveLength(1);
    run.session.seekEnd();
    expect(run.asked("reviewSeek").at(-1)).toMatchObject({ index: null });
    const step = { post: board(3), events: [] };
    run.answer({ index: 3, latestIndex: 3, arrival: { kind: "step", transition: step } });
    expect(run.session.getState().review).toEqual({ phase: "live" });
    expect(run.calls.at(-1)).toBe("landReview");
    // Said once, with the action.
    expect(run.sayings).toEqual([{ kind: "landed", index: 3 }]);
  });

  it("jumps from a moment further back, said once, as a drag let go at the end from there", async () => {
    const run = harness();
    await connect(run, 4);
    run.session.scrub(1);
    run.answer({ index: 1, latestIndex: 3, arrival: { kind: "jump", observation: board(1) } });
    run.session.seekEnd();
    run.answer({
      index: 3,
      latestIndex: 3,
      arrival: { kind: "step", transition: { post: board(3), events: [] } },
    });
    expect(run.session.getState().review).toEqual({ phase: "live" });
    expect(run.calls.at(-1)).toBe("exitReview");
    expect(run.sayings).toEqual([{ kind: "back", turn: null }]);
  });

  it("says the viewer's turn come during a reading at once, and the way back after it once", async () => {
    const run = harness();
    await connect(run, 3);
    // The turn passes to the rival at live: the page's turn announcer says that.
    run.session.receive(update(3, { active: 1 }));
    run.session.step("action", -1);
    run.answer({ index: 2, latestIndex: 3, arrival: { kind: "jump", observation: board() } });
    expect(isTurnCameInReview(run.session.getState())).toBe(false);
    run.session.receive(update(4, { active: 0, post: board(2) }));
    expect(run.sayings).toEqual([{ kind: "turnCame", day: 2 }]);
    expect(isTurnCameInReview(run.session.getState())).toBe(true);
    const returns = run.session.getState().reviewReturns;
    run.session.returnToLive();
    run.answer({ index: 4, latestIndex: 4, arrival: { kind: "jump", observation: board(2) } });
    expect(run.sayings.at(-1)).toEqual({ kind: "back", turn: { slot: 0, day: 2 } });
    expect(run.session.getState().reviewReturns).toBe(returns + 1);
  });

  it("keeps the review keys free while a step is out, and holds them only offline", async () => {
    const run = harness();
    await connect(run, 4);
    run.session.step("action", -1);
    // The step is out and unanswered: busy, but not offline.
    expect(isReviewBusy(run.session.getState())).toBe(true);
    expect(isReviewOffline(run.session.getState())).toBe(false);
  });

  it("counts a reading out of one total, kept current by the actions that land", async () => {
    const run = harness();
    await connect(run, 4);
    run.session.step("action", -1);
    run.answer({ index: 2, latestIndex: 3, arrival: { kind: "jump", observation: board(2) } });
    run.session.receive(update(4));
    const state = run.session.getState();
    // The answer said 3; the match has moved on to 4, and every count says so.
    expect(reviewPosition(state.review)).toEqual({ index: 2, total: 3 });
    expect(reviewTotal(state)).toBe(4);
    expect(reviewKeysSlice(state).total).toBe(4);
    expect(readingLog(state)?.total).toBe(4);
    expect(momentSlice(state).total).toBe(4);
  });

  it("counts a reading out of an answer that says more than an outline asked for again", async () => {
    const run = harness();
    await connect(run, 5);
    run.session.step("action", -1);
    // An action missed: the outline stands as it was until it is told again.
    run.session.receive(update(7));
    run.answer({ index: 3, latestIndex: 7, arrival: { kind: "jump", observation: board(3) } });
    const state = run.session.getState();
    expect(state.outline).toHaveLength(5);
    expect(reviewTotal(state)).toBe(7);
    expect(momentSlice(state).total).toBe(7);
  });

  it("asks for a long turn's lines one run at a time, each as the last is answered", async () => {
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
      arrival: { kind: "jump", observation: board() },
    });
    expect(run.asked("reviewSeek")).toMatchObject([{ type: "reviewSeek", index: 2 }]);
  });

  it("asks for the moment a drag let go on, when an action moved the end on past it first", async () => {
    const run = harness();
    await connect(run, 4);
    run.session.scrub(2);
    run.answer({ index: 2, latestIndex: 3, arrival: { kind: "jump", observation: board(2) } });
    // The thumb rests on the end, which asks nothing, and an action comes.
    run.session.scrub(3);
    run.session.receive(update(4));
    run.session.releaseScrub(3);
    expect(run.asked("reviewSeek").at(-1)).toMatchObject({ index: 3 });
  });

  it("asks nothing more for a drag let go on the moment it asked for", async () => {
    const run = harness();
    await connect(run, 5);
    run.session.scrub(1);
    run.session.scrub(2);
    run.session.releaseScrub(2);
    run.answer({ index: 1, latestIndex: 4, arrival: { kind: "jump", observation: board(1) } });
    run.answer({ index: 2, latestIndex: 4, arrival: { kind: "jump", observation: board(2) } });
    run.session.releaseScrub(2);
    expect(run.asked("reviewSeek")).toHaveLength(2);
  });

  it("goes back to live for a drag let go at the end", async () => {
    const run = harness();
    await connect(run, 4);
    run.session.scrub(2);
    run.answer({ index: 2, latestIndex: 3, arrival: { kind: "jump", observation: board(2) } });
    run.session.releaseScrub(3);
    expect(run.asked("reviewSeek").at(-1)).toMatchObject({ index: null });
  });

  it("stays live for a drag the way out ended before its moment was answered", async () => {
    const run = harness();
    await connect(run, 5);
    run.session.scrub(2);
    run.answer({ index: 2, latestIndex: 4, arrival: { kind: "jump", observation: board(2) } });
    run.session.scrub(1);
    // Escape mid-drag: the way out is asked, and the scrubber, losing focus, lets go.
    run.session.returnToLive();
    run.session.releaseScrub(1);
    run.answer({ index: 1, latestIndex: 4, arrival: { kind: "jump", observation: board(1) } });
    run.answer({ index: 4, latestIndex: 4, arrival: { kind: "jump", observation: board(4) } });
    expect(run.asked("reviewSeek")).toHaveLength(3);
    expect(run.session.getState().review.phase).toBe("live");
  });

  it("shows a scrubbed answer as a position, not as the action played", async () => {
    const run = harness();
    await connect(run, 4);
    run.session.scrub(2);
    run.answer({
      index: 2,
      latestIndex: 3,
      arrival: { kind: "step", transition: { post: board(1), events: POWER } },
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
    run.answer({ index: 1, latestIndex: 2, arrival: { kind: "jump", observation: board() } });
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
      arrival: { kind: "jump", observation: board() },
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

  it("sends the power that was chosen, once, and only on the seat's own turn", async () => {
    const run = harness();
    await connect(run, 1);
    expect(run.session.activatePower("scop")).toBe(true);
    expect(run.session.activatePower("cop")).toBe(false);
    expect(run.asked("activatePower")).toEqual([{ type: "activatePower", level: "scop" }]);

    const waiting = harness();
    await connect(waiting, 1);
    waiting.session.receive(update(1, { active: 1 }));
    expect(waiting.session.activatePower("cop")).toBe(false);
    expect(waiting.asked("activatePower")).toEqual([]);
  });
});
