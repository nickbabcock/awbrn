/** What a reading of the past says of its moments, and when: `useMomentAnnouncer` says it. */
import { replayMomentWords, turnBegan } from "#/matches/components/board_announcements.ts";
import type { Viewer } from "#/matches/components/transition_summary.ts";
import type { LogBoundary } from "#/matches/components/turn_log.ts";
import { passesTurn } from "#/matches/log_line.ts";

/**
 * How long a replay must hold still before a run of moves is said. A held
 * key or a dragged scrubber passes many moments; only where it stops is news.
 */
export const REPLAY_SETTLE_MS = 300;

export interface ReplayAt {
  index: number;
  day: number;
  activePlayerId: number | null;
}

/** Where a reading of the past stands, as the replay and a match's review report it. */
export interface MomentPosition {
  index: number;
  total: number;
  day: number;
  activePlayerId?: number | null;
  playing?: boolean;
  speed?: number;
}

/** How a reading's moments are said, and to whom. */
export interface MomentVoice {
  outline: readonly LogBoundary[] | null;
  nameOf: (playerId: number | null) => string | null;
  /** The seat reading back, whose own actions and turns are said as its own. */
  viewerSlot?: number | null;
  /** Who the lines are said to: an archive's, to somebody watching. */
  viewer?: Viewer;
  /** Said before the moment that opens a reading. */
  opening?: string;
}

/**
 * The words for moment `now` of a log, come to from `from`: its action, the
 * turn if one began on the way, its day if it was not one step on, and where
 * it stands unless the scrubber says so itself (`isPositionSaid`), after the
 * voice's opening if it opens a reading (`isOpening`).
 */
export function momentWords(
  from: ReplayAt,
  now: MomentPosition,
  { outline, nameOf, viewerSlot = null, viewer = "watcher", opening }: MomentVoice,
  isPositionSaid: boolean,
  isOpening = false,
): string {
  const boundary = outline?.[now.index];
  // A turn began on the way if the seat changed, or the day did. A step
  // that passes the turn always says whose it became, however it was come
  // to, so the same step always reads the same.
  const holder = now.activePlayerId ?? null;
  const isPassed = boundary?.summary ? passesTurn(boundary.summary) : false;
  const holderName = isPassed || turnBegan(from, now) ? nameOf(holder) : null;
  const isOwn = (slot: number | null) => viewerSlot !== null && slot === viewerSlot;
  const words = replayMomentWords({
    index: now.index,
    total: now.total,
    day: now.day,
    summary: boundary?.summary ?? null,
    actor: boundary && !isOwn(boundary.actingSlot) ? nameOf(boundary.actingSlot) : null,
    // A unit's owner is the engine's player id, which spells the seat.
    reader: { viewer, names: (owner) => nameOf(Number(owner)) },
    turnHolder: holderName === null ? null : { name: holderName, isViewer: isOwn(holder) },
    isDaySaid: now.index !== from.index + 1,
    isPositionSaid,
  });
  return isOpening && opening ? `${opening} ${words}` : words;
}

/**
 * What the moment announcer has heard. A single step is said at once; steps
 * that keep coming, or a jump, once they stop, as one sentence. Followed
 * quietly, as a live match is at live, the position is kept without a word,
 * and the next moment said opens a reading.
 */
export interface MomentsHeard {
  /** The position last heard, and whether it was followed quietly. */
  readonly heard: { index: number | null; isQuiet: boolean } | null;
  /** The moment last followed. */
  readonly last: ReplayAt | null;
  /** Where the moves being waited out began, while a wait runs. */
  readonly waitingFrom: ReplayAt | null;
  /** When the last move came. */
  readonly movedAt: number;
  /** The reading opened, and its opening is not said yet. */
  readonly isOpening: boolean;
}

export const NOTHING_HEARD: MomentsHeard = {
  heard: null,
  last: null,
  waitingFrom: null,
  movedAt: -Infinity,
  isOpening: false,
};

export type MomentEvent =
  /** The position is `position`, followed quietly (`isQuiet`) or said, at `now`. */
  | { type: "moved"; position: MomentPosition | null; isQuiet: boolean; now: number }
  /** The wait for a run of moves to stop ran out. */
  | { type: "waited" }
  /** An archive began to play itself: a step still settling is passed. */
  | { type: "played" };

export type MomentNews =
  | { kind: "none" }
  /** Say the moment now, come to from `from`, opened with the reading's opening (`isOpening`). */
  | { kind: "say"; from: ReplayAt; isOpening: boolean }
  /** Wait for the moves to stop, from the start again: the wait is from `from`. */
  | { kind: "wait"; from: ReplayAt }
  /** Stop any wait. */
  | { kind: "cancel" }
  /** An archive playing itself began a turn: say whose. */
  | { kind: "turn" };

const NONE: MomentNews = { kind: "none" };
const CANCEL: MomentNews = { kind: "cancel" };

/** The announcer after `event`, and what it says or waits for. */
export function hearMoment(
  state: MomentsHeard,
  event: MomentEvent,
): { state: MomentsHeard; news: MomentNews } {
  switch (event.type) {
    case "waited":
      if (state.waitingFrom === null) return { state, news: NONE };
      return say({ ...state, waitingFrom: null }, state.waitingFrom);
    case "played":
      if (state.waitingFrom === null) return { state, news: NONE };
      return { state: { ...state, waitingFrom: null }, news: CANCEL };
    case "moved":
      return moved(state, event);
    default:
      return event satisfies never;
  }
}

function moved(
  state: MomentsHeard,
  { position, isQuiet, now }: Extract<MomentEvent, { type: "moved" }>,
): { state: MomentsHeard; news: MomentNews } {
  const index = position?.index ?? null;
  // Only a new moment, or a change between said and quiet, is news.
  if (state.heard?.index === index && state.heard.isQuiet === isQuiet) {
    return { state, news: NONE };
  }
  const heard = { index, isQuiet };
  if (position === null) {
    // Before the outline comes there is no position, and quiet still opens.
    const isOpening = isQuiet || state.isOpening;
    return { state: { ...state, heard, last: null, waitingFrom: null, isOpening }, news: CANCEL };
  }
  const previous = state.last;
  const last = {
    index: position.index,
    day: position.day,
    activePlayerId: position.activePlayerId ?? null,
  };
  if (isQuiet) {
    return {
      state: { ...state, heard, last, waitingFrom: null, isOpening: true },
      news: CANCEL,
    };
  }
  // The archive opening is the page's own news.
  if (previous === null || previous.index === position.index) {
    return { state: { ...state, heard, last }, news: NONE };
  }
  const isRun = now - state.movedAt < REPLAY_SETTLE_MS;
  const next = { ...state, heard, last, movedAt: now };
  // An archive playing itself would say every action over the last; it
  // says each turn as it begins instead, by the same test as a step.
  if (position.playing) {
    return {
      state: next,
      news: turnBegan(previous, position) ? { kind: "turn" } : NONE,
    };
  }
  if (state.waitingFrom === null && !isRun && position.index === previous.index + 1) {
    return say(next, previous);
  }
  const from = state.waitingFrom ?? previous;
  return { state: { ...next, waitingFrom: from }, news: { kind: "wait", from } };
}

function say(state: MomentsHeard, from: ReplayAt): { state: MomentsHeard; news: MomentNews } {
  return {
    state: { ...state, isOpening: false },
    news: { kind: "say", from, isOpening: state.isOpening },
  };
}
