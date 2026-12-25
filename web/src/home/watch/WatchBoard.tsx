/*
 * The recorded match on the board: the replay player's own, with nothing of the replay page around it.
 */

import { Stack } from "@astryxdesign/core/Stack";
import * as stylex from "@stylexjs/stylex";
import { useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from "react";
import { GameRunner } from "#/engine/game_runner.ts";
import { useGameStore } from "#/engine/store.ts";
import { boardCanvasClass } from "#/matches/components/BoardTable.tsx";
import match from "./match.zip?url";
import { COVER_MS, ROWS } from "./WatchStage.tsx";

/** How long the end stands before the match begins again. */
const END_MS = 4000;

export default function WatchBoard({
  isPaused,
  onCover,
  onFail,
  onOpen,
}: {
  isPaused: boolean;
  /** Whether the picture of the start stands over the board. */
  onCover: (isCovered: boolean) => void;
  onFail: () => void;
  onOpen: () => void;
}) {
  const container = useRef<HTMLDivElement>(null);
  const [runner, setRunner] = useState<GameRunner | null>(null);
  const [isInView, setIsInView] = useState(true);
  const position = useGameStore((state) => state.replayPosition);
  const isOpen = position !== null;
  const isAtStart = position?.index === 0;
  const isAtEnd = position !== null && position.index === position.total;
  const isAgain = useRef(false);
  const fail = useEffectEvent(onFail);
  const cover = useEffectEvent(onCover);
  const open = useEffectEvent(onOpen);

  useLayoutEffect(() => {
    const game = new GameRunner({ isWatched: true });
    game.host.setClassName(boardCanvasClass);
    game.host.attach(container.current!);
    const stopHearing = game.onEngineFailure(() => fail());
    let isGone = false;
    void load(game, () => !isGone).catch((error: unknown) => {
      if (isGone) return;
      report(error);
      fail();
    });
    setRunner(game);
    return () => {
      isGone = true;
      stopHearing();
      game.dispose();
      useGameStore.getState().actions.reset();
    };
  }, []);

  // Off screen the match waits.
  useEffect(() => {
    if (runner === null) return;
    const watcher = new IntersectionObserver((entries) => {
      const { isIntersecting } = entries.at(-1)!;
      setIsInView(isIntersecting);
      if (isIntersecting) runner.host.wake();
      else runner.host.rest();
    });
    watcher.observe(container.current!);
    return () => watcher.disconnect();
  }, [runner]);

  // The page cuts the board to the map, which fills it at any size.
  useEffect(() => {
    if (runner === null || !isOpen) return;
    const fit = () =>
      runner.openView(container.current!.getBoundingClientRect().height / ROWS).catch(report);
    const watcher = new ResizeObserver(() => void fit());
    watcher.observe(container.current!);
    // The picture goes once the board stands as it does.
    void fit().then(() => {
      open();
      cover(false);
    });
    return () => watcher.disconnect();
  }, [isOpen, runner]);
  useEffect(() => {
    if (isAtStart && isAgain.current) cover(false);
    isAgain.current = isOpen;
  }, [isAtStart, isOpen]);

  const isPlaying = isOpen && !isPaused && isInView;
  useEffect(() => {
    if (runner === null || !isOpen || isAtEnd) return;
    runner.replaySetPlaying(isPlaying).catch(report);
  }, [isAtEnd, isOpen, isPlaying, runner]);
  useEffect(() => {
    if (runner === null || !isAtEnd || !isPlaying) return;
    let timer = window.setTimeout(() => {
      cover(true);
      timer = window.setTimeout(() => runner.replayJump(0).catch(report), COVER_MS);
    }, END_MS);
    return () => window.clearTimeout(timer);
  }, [isAtEnd, isPlaying, runner]);

  return <Stack inert ref={container} xstyle={styles.board} />;
}

async function load(game: GameRunner, isCurrent: () => boolean): Promise<void> {
  const response = await fetch(match);
  if (!response.ok) throw new Error(`The match is not there: ${response.status}`);
  const archive = new Uint8Array(await response.arrayBuffer());
  if (!isCurrent()) return;
  const outcome = await game.loadReplay(archive, isCurrent).outcome;
  if (outcome.kind === "failed" || outcome.kind === "refused") {
    throw new Error("The match could not be opened.");
  }
}

function report(error: unknown): void {
  console.error("The board refused:", error);
}

const styles = stylex.create({
  board: {
    position: "absolute",
    inset: 0,
  },
});
