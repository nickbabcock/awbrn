import { describe, expect, it } from "vitest";
import { isTipQuietAfterKey, isTipQuietAfterMove } from "#/components/tip_quiet.ts";
import { reviewSayingWords, turnChangeWords } from "#/matches/components/board_announcements.ts";
import {
  hearMoment,
  momentWords,
  NOTHING_HEARD,
  type MomentEvent,
  type MomentPosition,
} from "#/matches/components/moment_announcer.ts";
import { reviewSaying, sessionMoment, sessionVoice } from "#/matches/components/session_moment.ts";
import type { CalledArmy } from "#/matches/match_armies.ts";
import { isTurnCameInReview, viewerType } from "#/matches/match_session_machine.ts";
import { momentSlice } from "#/matches/match_session_slices.ts";
import { board, connect, harness, update } from "#/matches/session_harness.ts";

const TURN = (key: string, isViewer: boolean, day = 4) => ({
  key,
  scope: "m",
  day,
  name: isViewer ? "You" : "Rival",
  isViewer,
});

describe("what a review says of the live turn", () => {
  it("says a turn that passes at live, and leaves one that passes in a reading to the session", () => {
    expect(turnChangeWords(TURN("0", true), TURN("1", false), false)).toBe(
      "Ended the turn. Rival's turn, day 4.",
    );
    // Followed quietly as it passes; the turn said last is then that one.
    expect(turnChangeWords(TURN("0", true), TURN("1", false), true)).toBeNull();
    expect(turnChangeWords(TURN("1", false), TURN("1", false), false)).toBeNull();
    // Nor the turn the page opened on, or another match's.
    expect(turnChangeWords(null, TURN("0", true), false)).toBeNull();
    expect(turnChangeWords(TURN("0", true), { ...TURN("1", false), scope: "n" }, false)).toBeNull();
  });
});

describe("what the session says of a reading, in words", () => {
  const names = (slot: number) => (slot === 1 ? "Rival" : "You");

  it("says the viewer's own turn as it comes, and nothing of it for a watcher", () => {
    expect(reviewSayingWords({ kind: "turnCame", day: 5 }, 0, names)).toBe(
      "Your turn, day 5. Back to live to act.",
    );
    expect(reviewSayingWords({ kind: "turnCame", day: 5 }, null, names)).toBeNull();
  });

  it("names another's turn on the way back, and only Back to live for the viewer's own", () => {
    expect(reviewSayingWords({ kind: "back", turn: { slot: 1, day: 4 } }, 0, names)).toBe(
      "Back to live. Rival's turn, day 4.",
    );
    expect(reviewSayingWords({ kind: "back", turn: { slot: 0, day: 4 } }, 0, names)).toBe(
      "Back to live.",
    );
    expect(reviewSayingWords({ kind: "back", turn: null }, 0, names)).toBe("Back to live.");
  });

  it("says a landing with the action it played, as one sentence", () => {
    expect(reviewSayingWords({ kind: "landed", index: 3 }, 0, names, "Rival acted.")).toBe(
      "Rival acted. Back to live.",
    );
    expect(reviewSayingWords({ kind: "landed", index: 3 }, 0, names, null)).toBe("Back to live.");
  });
});

/** Two armies, seat 1 the rival's. */
const ARMIES: CalledArmy[] = [
  { entry: { playerId: 0, displayFactionName: "Orange Star" }, userId: "user-0", name: "You" },
  { entry: { playerId: 1, displayFactionName: "Blue Moon" }, userId: "user-1", name: "Rival" },
];

/**
 * A live match as the page says it, seat 0 reading: what the session says of
 * a reading, and the moment announcer, which hears the session after each
 * step of the test as the page renders it. The page's clock holds still, so
 * moves after the first come as a run.
 */
async function sayingMatch(length: number) {
  const said: string[] = [];
  const run = harness({
    ports: {
      sayReview: (saying) => {
        const words = reviewSaying(saying, run.session.getState(), ARMIES, 0, true);
        if (words !== null) said.push(words);
      },
    },
  });
  await connect(run, length);
  let heard = NOTHING_HEARD;
  const hear = (event: MomentEvent) => {
    const { state, news } = hearMoment(heard, event);
    heard = state;
    const session = run.session.getState();
    const moment = momentSlice(session);
    const { position } = sessionMoment(moment);
    if (news.kind !== "say" || position === null) return;
    const voice = sessionVoice(moment.log, ARMIES, 0, viewerType(session));
    said.push(momentWords(news.from, position, voice, true, news.isOpening));
  };
  /** The page renders what `change` did to the session. */
  const act = (change: () => void) => {
    change();
    hear({ type: "moved", ...sessionMoment(momentSlice(run.session.getState())), now: 1000 });
  };
  act(() => {});
  /** The run of moves stops long enough to be said. */
  const settle = () => hear({ type: "waited" });
  const answer: typeof run.answer = (fields, seek) => act(() => run.answer(fields, seek));
  const backs = () => said.filter((words) => words.includes("Back to live")).length;
  return { run, said, act, settle, answer, backs };
}

describe("the way back, as the page says it", () => {
  it("says a step onto the newest action with it, and Back to live once", async () => {
    const { run, said, act, settle, answer, backs } = await sayingMatch(4);
    act(() => run.session.step("action", -1));
    answer({ index: 2, latestIndex: 3, arrival: { kind: "jump", observation: board(2) } });
    settle();
    act(() => run.session.step("action", 1));
    answer({
      index: 3,
      latestIndex: 3,
      arrival: { kind: "step", transition: { post: board(3), events: [] } },
    });
    settle();
    expect(said.at(-1)).toMatch(/Back to live\.$/);
    expect(backs()).toBe(1);
  });

  it("says a landing at once, though the match's next action follows on its heels", async () => {
    const { run, said, act, settle, answer, backs } = await sayingMatch(5);
    act(() => run.session.step("action", -1));
    answer({ index: 3, latestIndex: 4, arrival: { kind: "jump", observation: board(3) } });
    act(() => run.session.step("action", -1));
    answer({ index: 2, latestIndex: 4, arrival: { kind: "jump", observation: board(2) } });
    settle();
    said.length = 0;
    // Two quick steps: onto 3, then onto the newest, 4, which lands.
    act(() => run.session.step("action", 1));
    answer({ index: 3, latestIndex: 4, arrival: { kind: "jump", observation: board(3) } });
    act(() => run.session.step("action", 1));
    answer({
      index: 4,
      latestIndex: 4,
      arrival: { kind: "step", transition: { post: board(4), events: [] } },
    });
    // The rival's next action comes before a run of steps would settle.
    act(() => run.session.receive(update(5)));
    settle();
    expect(run.calls).toContain("landReview");
    expect(said.at(-1)).toMatch(/4 of 4\. Back to live\.$/);
    expect(backs()).toBe(1);
  });

  it("opens the next reading after a landing as a reading", async () => {
    const { run, said, act, settle, answer } = await sayingMatch(4);
    act(() => run.session.step("action", -1));
    answer({ index: 2, latestIndex: 3, arrival: { kind: "jump", observation: board(2) } });
    settle();
    act(() => run.session.step("action", 1));
    answer({
      index: 3,
      latestIndex: 3,
      arrival: { kind: "step", transition: { post: board(3), events: [] } },
    });
    settle();
    expect(said.at(-1)).toMatch(/Back to live\.$/);
    // No action between: the viewer looks again at what was just played.
    act(() => run.session.step("action", -1));
    answer({ index: 2, latestIndex: 3, arrival: { kind: "jump", observation: board(2) } });
    settle();
    expect(said.at(-1)).toMatch(/^Reviewing\. Orders are off until you're back to live\. /);
  });

  it("says Back to live once, and plays nothing, for a step on from a board showing the newest", async () => {
    const { run, said, act, settle, answer, backs } = await sayingMatch(4);
    // A drag held on the newest moment shows it: the board stands on it.
    act(() => run.session.seek({ index: 3, isScrub: true }));
    answer({ index: 3, latestIndex: 3, arrival: { kind: "jump", observation: board(3) } });
    settle();
    said.length = 0;
    act(() => run.session.seekEnd());
    answer({
      index: 3,
      latestIndex: 3,
      arrival: { kind: "step", transition: { post: board(3), events: [] } },
    });
    settle();
    expect(run.calls.at(-1)).toBe("exitReview");
    expect(said.at(-1)).toBe("Back to live.");
    expect(backs()).toBe(1);
  });

  it("says Back to live once when an action lands before the answer to a step onto the newest", async () => {
    const { run, act, settle, answer, backs } = await sayingMatch(4);
    act(() => run.session.step("action", -1));
    answer({ index: 2, latestIndex: 3, arrival: { kind: "jump", observation: board(2) } });
    settle();
    act(() => run.session.step("action", 1));
    act(() => run.session.receive(update(4)));
    answer({
      index: 4,
      latestIndex: 4,
      arrival: { kind: "step", transition: { post: board(4), events: [] } },
    });
    settle();
    expect(run.calls.at(-1)).toBe("exitReview");
    expect(backs()).toBe(1);
  });

  it("says the viewer's turn as it comes, then only Back to live", async () => {
    const { run, said, act, settle, answer, backs } = await sayingMatch(3);
    act(() => run.session.receive(update(3, { active: 1 })));
    settle();
    act(() => run.session.step("action", -1));
    answer({ index: 2, latestIndex: 3, arrival: { kind: "jump", observation: board() } });
    settle();
    said.length = 0;
    act(() => run.session.receive(update(4, { active: 0, post: board(2) })));
    expect(said).toEqual(["Your turn, day 2. Back to live to act."]);
    act(() => run.session.returnToLive());
    answer({ index: 4, latestIndex: 4, arrival: { kind: "jump", observation: board(2) } });
    settle();
    expect(said.at(-1)).toBe("Back to live.");
    expect(backs()).toBe(2);
  });

  it("names another's turn come in the reading on the way back, once", async () => {
    const { run, said, act, settle, answer } = await sayingMatch(3);
    act(() => run.session.step("action", -1));
    answer({ index: 1, latestIndex: 2, arrival: { kind: "jump", observation: board() } });
    settle();
    said.length = 0;
    act(() => run.session.receive(update(3, { active: 1, post: board(2) })));
    act(() => run.session.returnToLive());
    answer({ index: 3, latestIndex: 3, arrival: { kind: "jump", observation: board(2) } });
    settle();
    expect(said).toEqual(["Back to live. Rival's turn, day 2."]);
  });
});

describe("the viewer's turn around a reading", () => {
  it("is news only for a turn that came while they read", async () => {
    const run = harness();
    await connect(run, 3);
    const isCame = () => isTurnCameInReview(run.session.getState());
    run.session.step("action", -1);
    run.answer({ index: 1, latestIndex: 2, arrival: { kind: "jump", observation: board() } });
    // Their turn as the reading began: no news.
    expect(isCame()).toBe(false);
    run.session.receive(update(3, { active: 1, post: board(2) }));
    expect(isCame()).toBe(false);
    run.session.receive(update(4, { active: 0, post: board(2) }));
    expect(isCame()).toBe(true);
  });
});

describe("a live match's moment", () => {
  it("stands on its own day and seat, read back or followed at live", () => {
    const log = [
      { day: 1, actingSlot: null },
      { day: 1, actingSlot: 0 },
      { day: 2, actingSlot: 1 },
    ];
    const outline = log.map((line, index) => ({ ...line, activeSlot: index === 2 ? 0 : 1 }));
    const at = (isLive: boolean) => sessionMoment({ log, outline, at: 1, total: null, isLive });
    expect(at(false)).toEqual({
      position: { index: 1, total: 2, day: 1, activePlayerId: 1 },
      isQuiet: false,
    });
    expect(at(true).position).toEqual({ index: 2, total: 2, day: 2, activePlayerId: 0 });
  });
});

describe("what a review says of its moments", () => {
  const at = (index: number): MomentPosition => ({ index, total: 3, day: 1, activePlayerId: 1 });

  /** The announcer hearing each event in turn, and what it said or waited for. */
  function moments(events: MomentEvent[]) {
    let heard = NOTHING_HEARD;
    return events.map((event) => {
      const { state, news } = hearMoment(heard, event);
      heard = state;
      return news;
    });
  }

  it("opens a reading by saying orders are off, once", () => {
    const news = moments([
      { type: "moved", position: at(3), isQuiet: true, now: 1000 },
      { type: "moved", position: at(2), isQuiet: false, now: 1000 },
      { type: "waited" },
      { type: "moved", position: at(1), isQuiet: false, now: 2000 },
      { type: "waited" },
    ]);
    const says = news.filter((each) => each.kind === "say");
    expect(says).toHaveLength(2);
    expect(says[0]).toMatchObject({ isOpening: true, from: { index: 3 } });
    expect(says[1]).toMatchObject({ isOpening: false, from: { index: 2 } });
  });

  it("opens a reading begun before the outline came by saying orders are off", () => {
    const news = moments([
      // Live, with no outline yet to follow.
      { type: "moved", position: null, isQuiet: true, now: 1000 },
      // A step pressed before the outline came: the reading opens.
      { type: "moved", position: null, isQuiet: false, now: 1000 },
      // The outline comes, on its end, and the step lands one back.
      { type: "moved", position: at(3), isQuiet: false, now: 1000 },
      { type: "moved", position: at(2), isQuiet: false, now: 1000 },
      { type: "waited" },
    ]);
    expect(news.filter((each) => each.kind === "say")).toEqual([
      { kind: "say", from: { index: 3, day: 1, activePlayerId: 1 }, isOpening: true },
    ]);
  });

  it("follows a move made at live quietly, saying nothing of it", () => {
    const news = moments([
      { type: "moved", position: at(3), isQuiet: true, now: 1000 },
      { type: "moved", position: at(2), isQuiet: true, now: 1000 },
      { type: "waited" },
    ]);
    expect(news.map((each) => each.kind)).toEqual(["cancel", "cancel", "none"]);
  });

  it("says a single step at once, and waits out a run of them or a jump", () => {
    const news = moments([
      { type: "moved", position: at(0), isQuiet: false, now: 0 },
      { type: "moved", position: at(1), isQuiet: false, now: 1000 },
      { type: "moved", position: at(2), isQuiet: false, now: 1100 },
      { type: "moved", position: at(3), isQuiet: false, now: 1200 },
      { type: "waited" },
      { type: "moved", position: at(1), isQuiet: false, now: 3000 },
    ]);
    expect(news).toEqual([
      { kind: "none" },
      { kind: "say", from: { index: 0, day: 1, activePlayerId: 1 }, isOpening: false },
      { kind: "wait", from: { index: 1, day: 1, activePlayerId: 1 } },
      { kind: "wait", from: { index: 1, day: 1, activePlayerId: 1 } },
      { kind: "say", from: { index: 1, day: 1, activePlayerId: 1 }, isOpening: false },
      { kind: "wait", from: { index: 3, day: 1, activePlayerId: 1 } },
    ]);
  });
});

describe("the keys' tooltips", () => {
  it("hold still from a key pressed until Tab or a pointer that moves", () => {
    let isQuiet = isTipQuietAfterKey(false, "Escape");
    expect(isQuiet).toBe(true);
    isQuiet = isTipQuietAfterKey(isQuiet, "Shift");
    expect(isQuiet).toBe(true);
    // A layout under a resting pointer moves it by nothing.
    isQuiet = isTipQuietAfterMove(isQuiet, 0, 0);
    expect(isQuiet).toBe(true);
    isQuiet = isTipQuietAfterKey(isQuiet, "Tab");
    expect(isQuiet).toBe(false);
    // Shift, as Shift+Tab begins, leaves them open.
    expect(isTipQuietAfterKey(isQuiet, "Shift")).toBe(false);
    isQuiet = isTipQuietAfterKey(isQuiet, "Enter");
    expect(isQuiet).toBe(true);
    expect(isTipQuietAfterMove(isQuiet, 3, 0)).toBe(false);
  });
});
