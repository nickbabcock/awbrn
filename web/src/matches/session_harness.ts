/**
 * A match session over a fake socket and engine, for the session's tests and
 * the page's: the boards, frames and answers the host sends, and a session
 * that records what it asked of the engine and said.
 */
import { type Mock, vi } from "vitest";
import type { BoardHandle, BoardOutcome, MatchBoardKey } from "#/engine/game_runner.ts";
import type { AwbrnMapDocument } from "#/maps/map_document.ts";
import type { Observation, ObservedEvent, PlayerStatus, PowerState } from "#/wasm/awbrn_server.js";
import type {
  InitialBoardMessage,
  MatchWebSocketMessage,
  PlayerCommand,
  ReviewBoundary,
  ReviewRequest,
  ReviewSeekRequest,
  ReviewStateMessage,
} from "./match_protocol.ts";
import { MatchSession, type SessionEngine, type SessionPorts } from "./match_session.ts";
import type { ReviewSaying } from "./match_session_machine.ts";

/** A board as the session reads it: the day, and each seat's standing. */
export function board(
  day = 1,
  players: { status?: PlayerStatus; power?: PowerState["type"] }[] = [{}, {}],
): Observation {
  const ids = players.map((_, slot) => String(slot));
  return {
    ruleset: { id: "awbw", revision: "test" },
    settings: {
      fog: false,
      income_per_property: 1000,
      starting_funds: 0,
      powers: "enabled",
      tags: false,
      weather: "clear",
      lab_units: [],
      unit_bans: [],
      commander_bans: { lead: [], backup: [] },
      capture_limit: null,
      day_limit: null,
      unit_limit: null,
    },
    board: { width: 0, height: 0, tiles: [] },
    teams: ids.map((id) => ({ id, status: "active" })),
    players: players.map((player, slot) => ({
      id: String(slot),
      team: String(slot),
      relation: slot === 0 ? "self" : "opponent",
      status: player.status ?? "active",
      commanders: [],
      power_state:
        player.power === undefined || player.power === "none"
          ? { type: "none" }
          : { type: player.power, commander_slot: 0 },
    })),
    turn: { day, active_player: "0", phase: "unit-action", order: ids, position: 0 },
    weather: { kind: "clear", remaining_turns: 0 },
    units: [],
    match: { status: "active", own_team_offers: [] },
  };
}

export function boundary(
  day: number,
  actingSlot: number | null,
  activeSlot: number,
): ReviewBoundary {
  return { day, actingSlot, activeSlot };
}

/** One action as a seat is sent it, reaching boundary `index`. */
export function update(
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

/** The map a match is played on: one plain, as the fake engine draws nothing. */
const MAP: AwbrnMapDocument = {
  map_format: 1,
  width: 1,
  height: 1,
  terrain: [1],
  units: [],
  metadata: { name: "Map", author: "test", player_count: 2 },
};

export function opening(
  observation: Observation | null = board(),
  latestIndex = 0,
): InitialBoardMessage {
  return {
    type: "initialBoard",
    mapId: "map",
    revision: 1,
    map: MAP,
    gameState:
      observation === null
        ? null
        : {
            viewerSlotIndex: 0,
            latestIndex,
            day: 1,
            activePlayerSlot: 0,
            phase: "PlayerTurn",
            players: [],
            observation,
          },
  };
}

export const settled = () => new Promise((resolve) => setTimeout(resolve, 0));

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
  /** The board opened, and failed since, for `reason`. */
  breaks(reason: string): void;
}

export function harness({
  isTaken = true,
  isFogged = false,
  ports = {},
  // Seeks go as soon as they may; the gap between them is tested apart.
  pacing = { minGapMs: 0 },
}: {
  /** Whether the engine takes each board as it is asked for. */
  isTaken?: boolean;
  isFogged?: boolean;
  /** The page's sinks in place of the recording ones. */
  ports?: Partial<SessionPorts>;
  /** How seeks are paced in time, in place of none. */
  pacing?: ConstructorParameters<typeof MatchSession>[3];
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
    let breaks!: (reason: string) => void;
    const accepted = new Promise<boolean>((resolve) => (take = resolve));
    const outcome = new Promise<BoardOutcome>((resolve) => (end = resolve));
    const broken = new Promise<string>((resolve) => (breaks = resolve));
    boards.push({
      ticket,
      live,
      isAgain,
      isUnseen,
      take: (taken = true) => take(taken),
      end,
      breaks,
    });
    if (isTaken) take(true);
    return { ticket, accepted, outcome, broken };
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
    landBoardReview: (_board, ticket, transition) => {
      sequence.push("landReview");
      if (!reviewStep("landReview", ticket)) return refused();
      shown.push(transition);
      return Promise.resolve();
    },
    rejectPendingCommand: async () => void calls.push("reject"),
  };
  const key: MatchBoardKey = { matchId: "m" };
  const session = new MatchSession(engine, key, { players: [], isFogged }, pacing);
  const announce: Mock<SessionPorts["announce"]> = vi.fn();
  /** What the session said of each reading, in order. */
  const sayings: ReviewSaying[] = [];
  session.bind({
    send: (message) => {
      if (!isOpen) return false;
      sent.push(message);
      return true;
    },
    closeMenus: () => calls.push("closeMenus"),
    announce,
    sayReview: (saying) => sayings.push(saying),
    ...ports,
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
    sayings,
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

export type Run = ReturnType<typeof harness>;

/** Connect `run` as seat 0 to a match `length` boundaries long, on its newest board. */
export async function connect(run: ReturnType<typeof harness>, length: number) {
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
