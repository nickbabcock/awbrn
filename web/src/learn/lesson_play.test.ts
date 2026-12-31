import { beforeEach, expect, it, vi } from "vitest";
import type { BoardHandle } from "#/engine/game_runner.ts";
import { useGameStore } from "#/engine/store.ts";
import type { PlayerCommand } from "#/matches/match_protocol.ts";
import type { LessonReport } from "#/wasm/awbrn_wasm.js";
import type { LessonFile } from "./lesson.ts";
import { NEW_PLAY, openLesson, type LessonRunner } from "./lesson_play.ts";

const LESSON = {
  goals: [{ id: "hq", text: "", hints: [] }],
  marks: [],
  moments: [],
} as unknown as LessonFile;
const order = (unit_id: number) => ({ type: "moveUnit", unit_id, path: [] }) as PlayerCommand;
const END: PlayerCommand = { type: "endTurn" };

const board = () =>
  ({
    accepted: Promise.resolve(),
    outcome: Promise.resolve({ kind: "opened" }),
  }) as unknown as BoardHandle;
const runner = {
  lessonOrder: vi.fn<LessonRunner["lessonOrder"]>(async () => {}),
  loadLesson: vi.fn(board),
  playLesson: vi.fn(async () => {}),
  playLessonCpu: vi.fn(async () => {}),
  rejectPendingCommand: vi.fn(async () => {}),
  returnLesson: vi.fn(board),
} satisfies Record<keyof LessonRunner, unknown>;

/** The board comes to rest after so many orders. */
const rest = (position: number, more: Partial<LessonReport> = {}) => {
  const isPlayerTurn = more.isPlayerTurn ?? true;
  const turn = { day: 1, active_player: isPlayerTurn ? "0" : "1" };
  useGameStore.getState().actions.setLesson({
    position,
    observation: { turn, players: [], units: [], board: { tiles: [] } },
    events: position === 0 ? [] : [{ type: "public-event" }],
    isPlaying: false,
    isPlayerTurn,
    outcome: undefined,
    ...more,
  } as unknown as LessonReport);
  // What waited for it goes on.
  return new Promise((resolve) => setTimeout(resolve));
};

let play = NEW_PLAY;
let game: ReturnType<typeof openLesson>;
beforeEach(async () => {
  vi.clearAllMocks();
  game?.close();
  game = openLesson(runner, LESSON, (next) => (play = next));
  await rest(0);
});
const given = () => runner.lessonOrder.mock.calls.map(([command]) => command);

it("holds an order given before the last one's report, so each is taken back alone", async () => {
  void game.order(order(1));
  void game.order(order(2));
  await game.order(order(3));
  expect(given()).toEqual([order(1)]);
  expect(runner.rejectPendingCommand).toHaveBeenCalledTimes(1);

  await rest(1);
  expect(given()).toEqual([order(1), order(2)]);
  await rest(2);
  game.takeBack();
  expect(runner.returnLesson).toHaveBeenLastCalledWith(1);
  expect(play.entries).toHaveLength(1);
});

it("lets go of a held order once its turn is over or the one before is taken back", async () => {
  void game.order(order(1));
  void game.order(order(2));
  game.takeBack();
  // The report of the order taken back comes late, and is not heard.
  await rest(1);
  expect(play.standing.happened).toEqual([]);
  await rest(0);

  void game.order(END);
  void game.order(order(3));
  await rest(1, { isPlayerTurn: false });
  expect(given()).toEqual([order(1), END]);
  expect(runner.rejectPendingCommand).toHaveBeenCalledTimes(2);
  expect(runner.playLessonCpu).toHaveBeenCalledTimes(1);
});
