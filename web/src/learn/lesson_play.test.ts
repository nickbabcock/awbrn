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
  playLesson: vi.fn<LessonRunner["playLesson"]>(async () => {}),
  playLessonCpu: vi.fn(async () => {}),
  rejectPendingCommand: vi.fn(async () => {}),
  returnLesson: vi.fn(board),
} satisfies Record<keyof LessonRunner, unknown>;

/** The board comes to rest after so many orders. */
const rest = (
  position: number,
  { day = 1, ...more }: Partial<LessonReport> & { day?: number } = {},
) => {
  const isPlayerTurn = more.isPlayerTurn ?? true;
  const turn = { day, active_player: isPlayerTurn ? "0" : "1" };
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
const show = (next: typeof play) => void (play = next);
let game: ReturnType<typeof openLesson>;
beforeEach(async () => {
  vi.clearAllMocks();
  game?.close();
  game = openLesson(runner, LESSON, show);
  await rest(0);
});

it("goes back to the morning the open goal began, and plays the first day's script afresh", async () => {
  const script = [order(8), order(9)];
  const goals = [{ id: "first", when: { day: 2 } }, { id: "hq" }];
  game.close();
  game = openLesson(runner, { ...LESSON, firstDay: script, goals } as unknown as LessonFile, show);
  await rest(0);
  const night = { isPlayerTurn: false };
  await game.order(order(1));
  await game.order(END);
  for (const position of [2, 3, 4]) await rest(position, night);
  const scripted = [[order(8)], [order(9)], [END]];
  expect(runner.playLesson.mock.calls).toEqual(scripted);
  await rest(5, { day: 2 });
  await game.order(order(2));
  await game.order(END);
  await rest(7, { ...night, day: 2, outcome: "lost" });
  expect(play.standing).toMatchObject({ met: 1, end: "lost" });

  game.tryAgain();
  expect(runner.returnLesson).toHaveBeenLastCalledWith(5);
  expect(play.standing).toMatchObject({ met: 1, end: null });
  // A report of the board left behind is not heard, and no order is given until the other stands.
  await rest(8, { day: 2, outcome: "lost" });
  expect(play.standing.end).toBeNull();
  await game.order(order(3));
  expect(runner.rejectPendingCommand).toHaveBeenCalledTimes(1);
  await rest(5, { day: 2 });
  await game.order(order(3));
  expect(runner.lessonOrder).toHaveBeenLastCalledWith(order(3));
});

it("takes no order in the enemy's turn", async () => {
  await game.order(END);
  await rest(1, { isPlayerTurn: false });
  await game.order(order(1));
  expect(runner.lessonOrder.mock.calls).toEqual([[END]]);
  expect(runner.rejectPendingCommand).toHaveBeenCalledTimes(1);
  expect(runner.playLessonCpu).toHaveBeenCalledTimes(1);
});
