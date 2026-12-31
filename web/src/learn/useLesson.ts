import { useCallback, useEffect, useRef, useState } from "react";
import type { GameRunner } from "#/engine/game_runner.ts";
import type { PlayerCommand } from "#/matches/match_protocol.ts";
import type { LessonFile } from "./lesson.ts";
import { NEW_PLAY, openLesson } from "./lesson_play.ts";

/** Plays `lesson` on `runner` while the screen shows it. */
export function useLesson(runner: GameRunner, lesson: LessonFile) {
  const [play, setPlay] = useState(NEW_PLAY);
  const opened = useRef<ReturnType<typeof openLesson> | null>(null);
  useEffect(() => {
    const game = openLesson(runner, lesson, setPlay);
    opened.current = game;
    return game.close;
  }, [lesson, runner]);
  return {
    ...play,
    order: useCallback(async (command: PlayerCommand) => opened.current?.order(command), []),
    giveHint: () => opened.current?.giveHint(),
    takeBack: () => opened.current?.takeBack(),
    tryAgain: () => opened.current?.tryAgain(),
  };
}
