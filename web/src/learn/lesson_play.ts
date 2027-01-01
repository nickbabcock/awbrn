import type { GameRunner } from "#/engine/game_runner.ts";
import { useGameStore } from "#/engine/store.ts";
import type { PlayerCommand } from "#/matches/match_protocol.ts";
import type { LessonReport } from "#/wasm/awbrn_wasm.js";
import {
  hear,
  hint,
  OPENING,
  startAgain,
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
  /** An order is given, and the board has not come to rest on it. */
  isGiving: boolean;
  boardCount: number;
  failure: string | null;
}

/** How the lesson stood before the first order of a day. */
interface Morning {
  day: number;
  position: number;
  standing: Standing;
}

export const NEW_PLAY: Play = {
  standing: OPENING,
  doing: { menu: null, refused: null, unit: null },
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
  let mornings: readonly Morning[] = [];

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
    set({ isGiving: false, standing });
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

  return {
    order: async (command: PlayerCommand) => {
      if (awaited !== null || !report?.isPlayerTurn || play.standing.end !== null) {
        return runner.rejectPendingCommand();
      }
      const { observation, position } = report;
      const { day } = observation.turn;
      if (mornings.at(-1)?.day !== day) {
        mornings = [...mornings, { day, position, standing: play.standing }];
      }
      set({ isGiving: true });
      try {
        await runner.lessonOrder(command);
      } catch (cause) {
        set({ isGiving: false });
        throw cause;
      }
    },
    giveHint: () => set({ standing: hint(lesson, play.standing) }),
    /** To the morning of the day the open goal began. */
    tryAgain: () => {
      const { standing } = play;
      const at = mornings.findLastIndex(({ day }) => day <= standing.began);
      const morning = mornings[at];
      if (!morning) return;
      mornings = mornings.slice(0, at);
      awaited = morning.position;
      scripted = 0;
      set({ isGiving: false, standing: startAgain(lesson, morning.standing, standing) });
      runner.returnLesson(morning.position).accepted.catch(fail);
    },
    close: () => {
      isOpen = false;
      unsubscribe();
    },
  };
}
