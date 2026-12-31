import type { GameRunner } from "#/engine/game_runner.ts";
import { useGameStore } from "#/engine/store.ts";
import type { PlayerCommand } from "#/matches/match_protocol.ts";
import type { LessonReport } from "#/wasm/awbrn_wasm.js";
import {
  hear,
  hint,
  OPENING,
  takeBack,
  watch,
  type Doing,
  type LessonFile,
  type Standing,
} from "./lesson.ts";

export type LessonRunner = Pick<
  GameRunner,
  | "lessonOrder"
  | "loadLesson"
  | "playLesson"
  | "playLessonCpu"
  | "rejectPendingCommand"
  | "returnLesson"
>;

/** A lesson in play, as its screen shows it. */
export interface Play {
  standing: Standing;
  doing: Doing;
  /** How it stood before each order that can be taken back. */
  entries: readonly Entry[];
  /** An order is given, and the board has not come to rest on it. */
  isGiving: boolean;
  boardCount: number;
  failure: string | null;
}

export interface Entry {
  day: number;
  position: number;
  standing: Standing;
}

export const NEW_PLAY: Play = {
  standing: OPENING,
  doing: { menu: null, refused: null, unit: null },
  entries: [],
  isGiving: false,
  boardCount: 0,
  failure: null,
};

/** Plays a lesson on `runner`: the player's orders, the enemy's turns, and what is said to them. */
export function openLesson(runner: LessonRunner, lesson: LessonFile, show: (play: Play) => void) {
  let play = NEW_PLAY;
  let isOpen = true;
  const set = (change: Partial<Play>) => {
    play = { ...play, ...change };
    if (isOpen) show(play);
  };
  const fail = (cause: unknown) =>
    set({ failure: cause instanceof Error ? cause.message : String(cause) });

  let report: LessonReport | null = null;
  // The only report heard next, once the board goes back to it.
  let awaited: number | null = null;
  let scripted = 0;
  // Lets the order held behind the one being given go, if it still may.
  let release: ((mayGo: boolean) => void) | null = null;
  const settle = (mayGo: boolean) => {
    set({ isGiving: false });
    release?.(mayGo);
    release = null;
  };

  const playEnemy = (day: number) => {
    const script = day === 1 ? lesson.firstDay : undefined;
    if (!script) return runner.playLessonCpu();
    return runner.playLesson(script[scripted++] ?? { type: "endTurn" });
  };
  const onReport = (next: LessonReport) => {
    if (awaited !== null && next.position !== awaited) return;
    awaited = null;
    report = next;
    const standing = hear(lesson, play.standing, next);
    set({ standing });
    settle(standing.end === null && next.isPlayerTurn);
    if (standing.end === null && !next.isPlayerTurn && !next.isPlaying) {
      playEnemy(next.observation.turn.day).catch(fail);
    }
  };

  let spokenTo = "";
  const unsubscribe = useGameStore.subscribe((state, previous) => {
    if (state.lesson && state.lesson !== previous.lesson) onReport(state.lesson);
    const { inspectedUnit: unit, refusal, unitActions } = state;
    if (
      unit === previous.inspectedUnit &&
      unitActions === previous.unitActions &&
      refusal === previous.refusal
    ) {
      return;
    }
    const doing: Doing = {
      menu: unitActions && {
        orders: unitActions.options.map(({ name }) => name),
        stop: unitActions.destination,
      },
      refused: refusal === previous.refusal ? null : refusal,
      unit,
    };
    // A press on a unit of the player's that will not take the one in hand picks it up instead.
    const held = previous.inspectedUnit;
    const isSwap =
      held?.commanded &&
      unit &&
      (unit.position.x !== held.position.x || unit.position.y !== held.position.y);
    const about = isSwap ? { menu: null, refused: unit.position, unit: held } : doing;
    const key = JSON.stringify([about, refusal?.count]);
    set({
      doing,
      standing: key === spokenTo ? play.standing : watch(lesson, play.standing, about),
    });
    spokenTo = key;
  });

  const board = runner.loadLesson(lesson.setup);
  board.accepted.catch(fail);
  void board.outcome.then((outcome) => {
    if (outcome.kind === "failed") fail(outcome.reason);
    if (outcome.kind === "opened") set({ boardCount: play.boardCount + 1 });
  });

  const goBack = (at: number, cue: "back" | "back-day") => {
    const entry = play.entries[at];
    if (!entry) return;
    awaited = entry.position;
    set({
      entries: play.entries.slice(0, at),
      standing: takeBack(lesson, entry.standing, play.standing, cue),
    });
    settle(false);
    runner.returnLesson(entry.position).accepted.catch(fail);
  };

  return {
    /** An order given before the last one's report waits for it, so each can be taken back alone. */
    order: async (command: PlayerCommand) => {
      if (release) return runner.rejectPendingCommand();
      const mayGo = play.isGiving
        ? await new Promise<boolean>((resolve) => (release = resolve))
        : awaited === null;
      if (!mayGo || !report?.isPlayerTurn || play.standing.end !== null) {
        return runner.rejectPendingCommand();
      }
      const { entries, standing } = play;
      const { observation, position } = report;
      if (command.type === "endTurn") scripted = 0;
      set({
        entries: [...entries, { day: observation.turn.day, position, standing }],
        isGiving: true,
      });
      try {
        await runner.lessonOrder(command);
      } catch (cause) {
        set({ entries });
        settle(true);
        throw cause;
      }
    },
    giveHint: () => set({ standing: hint(lesson, play.standing) }),
    takeBack: () => goBack(play.entries.length - 1, "back"),
    /** To the morning of the day the open goal began. */
    tryAgain: () => {
      const { entries, standing } = play;
      const began = entries.find((entry) => entry.standing.met === standing.met) ?? entries.at(-1);
      goBack(
        entries.findIndex(({ day }) => day === began?.day),
        "back-day",
      );
    },
    close: () => {
      isOpen = false;
      unsubscribe();
    },
  };
}
