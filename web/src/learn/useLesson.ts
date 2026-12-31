import { useCallback, useEffect, useRef, useState } from "react";
import type { GameRunner } from "#/engine/game_runner.ts";
import { useGameStore } from "#/engine/store.ts";
import type { PlayerCommand } from "#/matches/match_protocol.ts";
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

/** How the lesson stood before an order. */
interface Entry {
  day: number;
  position: number;
  standing: Standing;
}

const IDLE: Doing = { menu: null, refused: null, unit: null };

/** Plays a lesson on `runner`: the player's orders, the enemy's turns, and what is said to them. */
export function useLesson(runner: GameRunner, lesson: LessonFile) {
  const [standing, setStanding] = useState(OPENING);
  const [doing, setDoing] = useState(IDLE);
  const [failure, setFailure] = useState<string | null>(null);
  const [entries, setEntries] = useState<readonly Entry[]>([]);
  const [boardCount, setBoardCount] = useState(0);
  // The reports of one update come one on another, faster than a render.
  const now = useRef({ standing, entries, firstDay: 0 });
  const update = useCallback((next: Standing) => {
    now.current.standing = next;
    setStanding(next);
  }, []);
  const keep = useCallback((next: readonly Entry[]) => {
    now.current.entries = next;
    setEntries(next);
  }, []);

  useEffect(() => {
    let isOpen = true;
    now.current.firstDay = 0;
    update(OPENING);
    keep([]);
    const fail = (cause: unknown) => {
      if (isOpen) setFailure(cause instanceof Error ? cause.message : String(cause));
    };
    const playEnemy = (day: number) => {
      const order = day === 1 ? lesson.firstDay?.[now.current.firstDay++] : undefined;
      // One at a time, so an order the player has made impossible is only skipped.
      if (order) runner.playLesson([order]).catch(fail);
      else if (day === 1 && lesson.firstDay) runner.playLesson([{ type: "endTurn" }]).catch(fail);
      else runner.playLessonCpu().catch(fail);
    };
    let spokenTo = "";
    const unsubscribe = useGameStore.subscribe((state, previous) => {
      if (state.lesson && state.lesson !== previous.lesson) {
        const next = hear(lesson, now.current.standing, state.lesson);
        update(next);
        if (next.end === null && !state.lesson.isPlayerTurn && !state.lesson.isPlaying) {
          playEnemy(state.lesson.observation.turn.day);
        }
      }
      const { inspectedUnit: unit, refusal, unitActions } = state;
      if (
        unit === previous.inspectedUnit &&
        unitActions === previous.unitActions &&
        refusal === previous.refusal
      ) {
        return;
      }
      const next: Doing = {
        menu: unitActions && {
          orders: unitActions.options.map(({ name }) => name),
          stop: unitActions.destination,
        },
        refused: refusal === previous.refusal ? null : refusal,
        unit,
      };
      setDoing(next);
      // A press on a tile the unit in hand cannot take lets go of it, or picks up the unit there.
      const held = previous.inspectedUnit;
      const isLetGo =
        held?.commanded &&
        (unit?.position.x !== held.position.x || unit.position.y !== held.position.y);
      const pressed = unit?.position ?? state.hoveredTile;
      const about = isLetGo ? { menu: null, refused: pressed, unit: held } : next;
      const key = JSON.stringify([about, refusal?.count]);
      if (key !== spokenTo) update(watch(lesson, now.current.standing, about));
      spokenTo = key;
    });
    const board = runner.loadLesson(lesson.setup);
    board.accepted.catch(fail);
    void board.outcome.then((outcome) => {
      if (outcome.kind === "failed") fail(outcome.reason);
      if (outcome.kind === "opened" && isOpen) setBoardCount((count) => count + 1);
    });
    return () => {
      isOpen = false;
      unsubscribe();
    };
  }, [keep, lesson, runner, update]);

  const order = useCallback(
    async (command: PlayerCommand) => {
      const report = useGameStore.getState().lesson;
      const before = now.current;
      if (before.standing.end !== null || !report) return runner.rejectPendingCommand();
      const day = report.observation.turn.day;
      const kept = before.entries;
      keep([...kept, { day, position: report.position, standing: before.standing }]);
      if (command.type === "endTurn") before.firstDay = 0;
      try {
        await runner.lessonOrder(command);
      } catch (cause) {
        keep(kept);
        throw cause;
      }
    },
    [keep, runner],
  );

  const goBack = (at: number, cue: "back" | "back-day") => {
    const entry = entries[at];
    if (!entry) return;
    keep(entries.slice(0, at));
    update(takeBack(lesson, entry.standing, now.current.standing, cue));
    runner.returnLesson(entry.position).accepted.catch((cause: unknown) => {
      setFailure(cause instanceof Error ? cause.message : String(cause));
    });
  };

  return {
    boardCount,
    doing,
    failure,
    standing,
    order,
    canTakeBack: entries.length > 0,
    giveHint: () => update(hint(lesson, now.current.standing)),
    takeBack: () => goBack(entries.length - 1, "back"),
    /** To the morning of the day the open goal began. */
    tryAgain: () => {
      const began = entries.find((entry) => entry.standing.met === standing.met) ?? entries.at(-1);
      const morning = entries.findIndex(({ day }) => day === began?.day);
      goBack(morning, "back-day");
    },
  };
}
