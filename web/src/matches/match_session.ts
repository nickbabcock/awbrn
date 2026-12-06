import { createStore, type StoreApi } from "zustand/vanilla";
import { LatestSeek, type LatestSeekOptions } from "#/components/latest_seek.ts";
import type { MatchBoardKey } from "#/engine/game_runner.ts";
import type { ActivatablePowerLevel } from "#/replay/power_meter.ts";
import type { ObservedTransition } from "#/wasm/awbrn_server.js";
import type {
  MatchSocketStop,
  MatchWebSocketMessage,
  MatchWebSocketStatus,
  PlayerCommand,
  ReviewRequest,
} from "./match_protocol.ts";
import { boardArrived, handBoardBack, stepTarget } from "./match_review.ts";
import {
  createInitialSession,
  currentIndex,
  hasBoard,
  isConnected,
  isOutlineCurrent,
  isOutlineWanted,
  isReading,
  reduceSession,
  reviewPosition,
  summariesQuestion,
  type MatchSessionState,
  type ReviewSeek,
  type SeenLiveAction,
  type SessionEffect,
  type SessionEvent,
  type TrackedOrder,
} from "./match_session_machine.ts";

/**
 * The interpreter of the match session's machine (`match_session_machine.ts`):
 * it feeds the machine the socket's frames and the page's intents, in order,
 * carries out the effects each step returns against the engine and the ports
 * the page lends it, and asks the host for what the state says is owed. It
 * is the only writer of its store, and knows nothing about React.
 */

/**
 * The host's answers wait mostly on the trip rather than the work, so a drag
 * keeps a few moments out at once and is shown more of what it crosses. A
 * step, the log and the way back to live go one at a time, so each answer is
 * read as the question it belongs to.
 */
const REVIEW_SEEKS: LatestSeekOptions<ReviewSeek> = {
  isSame: (a, b) => a.index === b.index && a.isScrub === b.isScrub,
  window: 3,
  overlaps: (seek) => seek.isScrub && seek.index !== null,
};

/** What the session drives: the board, by the page's key on it. */
export interface SessionEngine {
  expectBaseline(board: MatchBoardKey): void;
  applyLiveTransition(board: MatchBoardKey, transition: ObservedTransition): Promise<void>;
  applyReviewState(board: MatchBoardKey, transition: unknown): Promise<void>;
  enterBoardReview(board: MatchBoardKey): Promise<void>;
  exitBoardReview(board: MatchBoardKey): Promise<void>;
  rejectPendingCommand(): Promise<void>;
}

/** What the page lends the session while it is mounted. */
export interface SessionPorts {
  /** Write to the socket; false where it is not open. */
  send: (message: PlayerCommand | ReviewRequest) => boolean;
  /** Close the menus spelled against a board that leaves play. */
  closeMenus: () => void;
  /** Say an action that landed. */
  announce: (seen: SeenLiveAction) => void;
}

const UNBOUND: SessionPorts = {
  send: () => false,
  closeMenus: () => {},
  announce: () => {},
};

/**
 * The session for one match page: the state, the socket's frames in the
 * order they came, and the page's intents, with the engine driven in that
 * same order.
 */
export class MatchSession {
  /**
   * The state as the page reads it, published once each outermost event has
   * run its course. A component subscribes to the slice it shows.
   */
  readonly store: StoreApi<MatchSessionState> = createStore<MatchSessionState>()(() =>
    createInitialSession(),
  );
  /** The state as the session moves it, ahead of the store inside an event. */
  private state: MatchSessionState = this.store.getState();
  /** How deep in a frame (`inFrame`) the session is: what is owed is asked at the outermost. */
  private depth = 0;
  private ports: SessionPorts = UNBOUND;
  /**
   * Every question about the past, paced by the host's answers, and numbered:
   * an answer says the seek it answers, and one to a seek no longer out is
   * passed over.
   */
  private readonly seeks: LatestSeek<ReviewSeek>;

  constructor(
    private readonly engine: SessionEngine,
    private readonly board: MatchBoardKey,
  ) {
    this.seeks = new LatestSeek<ReviewSeek>(
      (target, id) => this.sendSeek(target, id),
      (isSeeking) => this.dispatch({ type: "seeking", isSeeking }),
      REVIEW_SEEKS,
    );
  }

  /** The state as it stands. */
  getState(): MatchSessionState {
    return this.state;
  }

  /** Lend the session the socket and the page's sinks; returns the release. */
  bind(ports: SessionPorts): () => void {
    this.ports = ports;
    return () => {
      if (this.ports === ports) this.ports = UNBOUND;
      this.seeks.reset();
    };
  }

  /** One frame from the socket, in the order it came. */
  receive = (message: MatchWebSocketMessage): void => {
    switch (message.type) {
      case "reviewState": {
        // An answer to a seek nothing waits on any more, as one a reading
        // took with it when it ended, is passed over.
        const target = this.seeks.target(message.seek);
        if (target === undefined) return;
        this.dispatch({ ...message, isScrub: target.isScrub });
        return;
      }
      case "reviewFailed": {
        const seek = message.request === "reviewSeek" ? message.seek : null;
        // A refusal of a seek nothing waits on is passed over too. One that
        // is waited on is its answer; the seeks after it are still answered.
        if (seek === undefined || (seek !== null && this.seeks.target(seek) === undefined)) return;
        // The seek let go and the refusal are one frame: the store is set
        // once, with both.
        this.inFrame(() => {
          if (seek !== null) this.seeks.fail(seek);
          this.dispatch({ ...message, isAnswerComing: this.seeks.flying !== null });
        });
        return;
      }
      default:
        this.dispatch(message);
    }
  };

  /** The socket's status as it changes, and why it stopped for good, if it did. */
  setSocket = (status: MatchWebSocketStatus, stopped: MatchSocketStop | null): void => {
    const { socket } = this.state;
    if (socket.status === status && socket.stopped === stopped) return;
    this.dispatch({ type: "socket", status, stopped });
  };

  /** Send an order the board spelled; a refusal puts the board back. */
  order(command: PlayerCommand): void {
    if (this.ports.send(command)) {
      this.dispatch({ type: "orderSent" });
    } else {
      this.dispatch({
        type: "orderUnsent",
        words: "The order could not be sent because the match connection is not open.",
        restore: true,
      });
    }
  }

  /** Build a unit; reports whether the order left. */
  build(command: Extract<PlayerCommand, { type: "build" }>): boolean {
    if (this.ports.send(command)) {
      this.dispatch({ type: "orderSent" });
      return true;
    }
    this.dispatch({
      type: "orderUnsent",
      words: "The unit could not be built because the match connection is not open.",
      restore: false,
    });
    return false;
  }

  /** End the seat's turn; reports whether the order left. */
  endTurn(): boolean {
    const state = this.state;
    if (state.pending.endTurn || !this.isOnTurn()) return false;
    return this.sendTracked(
      { type: "endTurn" },
      "endTurn",
      "The command could not be sent because the match connection is not open.",
    );
  }

  /**
   * Give the match up, from wherever the player is standing in it: the one
   * order a seat may send while another seat holds the turn.
   */
  resign(): boolean {
    const state = this.state;
    if (state.pending.resign || !isConnected(state) || typeof state.viewerSlot !== "number") {
      return false;
    }
    return this.sendTracked(
      { type: "resign" },
      "resign",
      "The match could not be resigned because the connection is not open.",
    );
  }

  activatePower(level: ActivatablePowerLevel): boolean {
    if (this.state.pending.power !== undefined || !this.isOnTurn()) return false;
    return this.sendTracked(
      { type: "activatePower", level },
      { power: level },
      "The CO power could not be activated because the connection is not open.",
    );
  }

  /** Ask for one boundary, or the match as it stands. */
  seek(target: ReviewSeek): void {
    if (!hasBoard(this.state)) return;
    this.requestSeek(target);
  }

  /**
   * A dragged scrubber passing a moment. The end of a live match is no moment
   * to read unless a reading is open.
   */
  scrub(index: number): void {
    if (!hasBoard(this.state)) return;
    const { outline, review } = this.state;
    if (outline === null || (index >= outline.length - 1 && !isReading(review))) return;
    // A step still waiting on the outline is older than the drag. One frame,
    // so the store never hears the step dropped without what follows it.
    this.inFrame(() => this.seekInPlaceOfHeld({ index, isScrub: true }));
  }

  /** A log line, read the way a step is: the action after it plays out. */
  readLine(index: number): void {
    if (!hasBoard(this.state)) return;
    const { outline, review } = this.state;
    if (outline === null || (index >= outline.length - 1 && !isReading(review))) return;
    this.requestSeek({ index, isScrub: false });
  }

  /** Leave a reading that failed, back to the match as it stands. */
  returnToLive(): void {
    this.dispatch({ type: "reviewErrorDismissed" });
    if (isReading(this.state.review)) this.requestSeek({ index: null, isScrub: false });
  }

  /**
   * Step by actions or by turns. A step from a viewer who has asked the match
   * nothing yet waits for the outline, so the first press does what every
   * later one does.
   */
  step(kind: "action" | "turn", delta: number): void {
    if (!hasBoard(this.state)) return;
    const state = this.state;
    const at = currentIndex(state);
    if (!isOutlineCurrent(state) || at === null) {
      // A step held for an outline that was never asked for would wait for
      // an answer nothing is coming back with, under a key that stays busy.
      if (state.outlineStatus !== "asked" && !this.askOutline()) {
        this.dispatch({ type: "seekAsked", isSent: false });
        return;
      }
      // The board waits out of play with the step, which the outline may yet
      // find nowhere to take (`stepsIdle`).
      this.beginReading();
      this.dispatch({ type: "stepHeld", step: { kind, delta } });
      return;
    }
    // A step pressed before the last one was answered counts from where that
    // one is going, so quick presses are each a step.
    const going = this.seeks.newest?.target;
    const from = going !== undefined && going.index !== null && !going.isScrub ? going.index : at;
    const target = stepTarget(state.outline!, from, kind, delta);
    if (target === null) {
      // Nothing further that way: a live board stays in play, and a step
      // still going keeps its busy key.
      if (this.seeks.flying === null) this.dispatch({ type: "stepsIdle" });
      return;
    }
    // The seek takes the board out of play as it goes (`sendSeek`).
    this.requestSeek({ index: target, isScrub: false });
  }

  /**
   * Ask for `target` in one frame: the board taken out of play, the question
   * recorded and its flight are published together, so the store never shows
   * a seek that has left as one nothing waits on.
   */
  private requestSeek(target: ReviewSeek): void {
    this.inFrame(() => this.seeks.request(target));
  }

  dismissMatchError(): void {
    this.dispatch({ type: "matchErrorDismissed" });
  }

  setResultOpen(isOpen: boolean): void {
    this.dispatch({ type: "resultOpened", isOpen });
  }

  /** The board the page loaded could not be drawn, and why. */
  boardFailed(words: string): void {
    this.dispatch({ type: "boardFailed", words });
  }

  /** Try again: a board is loading in place of the one that failed. */
  reloadBoard(): void {
    this.dispatch({ type: "boardReloading" });
  }

  /** A board the page loaded has opened. */
  boardLoaded(): void {
    this.dispatch({ type: "boardLoaded" });
  }

  private isOnTurn(): boolean {
    const { viewerSlot, activeSlot } = this.state;
    return isConnected(this.state) && typeof viewerSlot === "number" && viewerSlot === activeSlot;
  }

  private sendTracked(command: PlayerCommand, order: TrackedOrder, unsent: string): boolean {
    this.dispatch({ type: "trackedOrderSent", order });
    if (this.ports.send(command)) return true;
    this.dispatch({ type: "trackedOrderUnsent", order, words: unsent });
    return false;
  }

  /** Send what the pacing let out: a moment, or the way back to live. */
  private sendSeek({ index }: ReviewSeek, id: number): boolean {
    if (index === null) {
      // The end of a match still being played moves, so it is named rather
      // than counted to. The board is only marked as coming back once the
      // question is away: a mark left over a question that never left would
      // read the next answer as this one's.
      if (!isReading(this.state.review)) return false;
      const isSent = this.askSeek(null, id);
      this.dispatch({ type: "returnAsked", isSent });
      return isSent;
    }
    return this.askSeek(index, id);
  }

  private askSeek(index: number | null, seek: number): boolean {
    const isSent = this.ports.send({ type: "reviewSeek", index, seek });
    // The board is taken out of play once the question is away, before its
    // answer can come: one taken out for a question that never left would
    // wait for an answer nothing is coming back with. A reading already
    // open stays as it is, and says why.
    if (isSent) this.beginReading();
    this.dispatch({ type: "seekAsked", isSent });
    return isSent;
  }

  private askOutline(): boolean {
    if (!this.ports.send({ type: "reviewOutline" })) return false;
    this.dispatch({ type: "outlineAsked" });
    return true;
  }

  /** Take the board out of play: orders are spelled against units long moved. */
  private beginReading(): void {
    this.dispatch({ type: "readingBegun" });
  }

  /**
   * Move the state on by one event and run its effects, in order.
   *
   * An effect, or a question sent, can itself dispatch: a settled seek sends
   * the one waiting, which marks the reading begun. Those nested events are
   * reduced and run at once, inside the effect that caused them, so the
   * engine still hears everything in the order it happened. What the new
   * state owes the host, and the listeners, wait for the outermost event to
   * finish: they run once, in that order, against the state it left.
   */
  private dispatch(event: SessionEvent): void {
    this.inFrame(() => {
      const { state, effects } = reduceSession(this.state, event);
      this.state = state;
      for (const effect of effects) this.run(effect);
    });
  }

  /**
   * Run `body` as one outermost event, or as part of the one running. A frame
   * that moves the seeks before it is reduced, as a refusal does, runs both
   * in one, so neither the host nor the store hears the first half alone.
   */
  private inFrame(body: () => void): void {
    this.depth += 1;
    try {
      body();
      if (this.depth === 1) this.askWhatIsOwed();
    } finally {
      this.depth -= 1;
    }
    // The store is set once the outermost event has run its course, and
    // whole: a component whose slice did not change is not rendered again.
    if (this.depth === 0) this.store.setState(this.state, true);
  }

  /**
   * The questions the state says are owed, asked once after each outermost
   * event and in this order: the outline, then the shown day's lines, then a
   * step held for the outline. Each ask dispatches the intent that records
   * it, so the next event finds it asked.
   */
  private askWhatIsOwed(): void {
    if (isOutlineWanted(this.state)) this.askOutline();
    const run = summariesQuestion(this.state);
    if (run !== null && this.ports.send({ type: "reviewSummaries", ...run })) {
      this.dispatch({ type: "summariesAsked", ...run });
    }
    const { review, outline } = this.state;
    if (
      isReading(review) &&
      review.heldStep !== null &&
      outline !== null &&
      isOutlineCurrent(this.state)
    ) {
      const { kind, delta } = review.heldStep;
      const from = reviewPosition(review)?.index ?? outline.length - 1;
      const target = stepTarget(outline, from, kind, delta);
      this.seekInPlaceOfHeld(target === null ? null : { index: target, isScrub: false });
    }
  }

  /**
   * Let go of a step held for the outline, and ask for `target` in its place,
   * if there is one. With nowhere to go, or a seek that could not leave and
   * nothing else out, nothing is coming back to the reading: the keys are
   * given back, and a reading with no moment shown gives the board back too
   * (`stepsIdle`).
   */
  private seekInPlaceOfHeld(target: ReviewSeek | null): void {
    this.dispatch({ type: "heldStepDropped" });
    if (target !== null) this.seeks.request(target);
    if (target === null || this.seeks.newest === null) this.dispatch({ type: "stepsIdle" });
  }

  private run(effect: SessionEffect): void {
    const { engine, board } = this;
    switch (effect.type) {
      case "boardArrived":
        boardArrived(engine, board, effect.message);
        return;
      case "applyLive":
        void engine.applyLiveTransition(board, effect.transition).catch((error: unknown) => {
          console.error("Error applying a live transition:", error);
        });
        return;
      case "showMoment":
        void engine.applyReviewState(board, effect.transition).catch((error: unknown) => {
          console.error("Error showing a reviewed position:", error);
          this.dispatch({ type: "readingFailed" });
        });
        return;
      case "enterReading":
        this.ports.closeMenus();
        void engine.enterBoardReview(board).catch((error: unknown) => {
          console.error("Error taking the board out of play:", error);
        });
        return;
      case "handBack":
        // The live board is read once the engine has left the reading: an
        // action that landed on the way has gone on the board already, and
        // the board this effect was made with would undo it.
        handBoardBack(engine, board, () => this.state.livePost).catch((error: unknown) => {
          console.error("Error returning to the live match:", error);
          this.dispatch({ type: "handBackFailed" });
        });
        return;
      case "leaveReading":
        // A board left under review holds the live match at the edge, so the
        // next connection's own board would wait there rather than be played.
        void engine.exitBoardReview(board).catch((error: unknown) => {
          console.error("Error giving the board back after a dropped connection:", error);
        });
        return;
      case "restoreOrder":
        // A command the server refuses, or one that never leaves, puts the
        // board back the way it was: the unit selected at its origin with its
        // route intact, so a retry is one press.
        void engine.rejectPendingCommand().catch((error: unknown) => {
          console.error("Error restoring the board after a refused command:", error);
        });
        return;
      case "announce":
        this.ports.announce(effect.seen);
        return;
      case "settleSeek":
        this.seeks.settle(effect.seek);
        return;
      case "resetSeeks":
        this.seeks.reset();
        return;
      default:
        effect satisfies never;
    }
  }
}
