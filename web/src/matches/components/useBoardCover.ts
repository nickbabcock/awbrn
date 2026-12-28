import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import type { GameRunner } from "#/engine/game_runner.ts";

/**
 * Tells the board how much of its foot the orders cover, for the orders'
 * `onCover`: the engine keeps the unit's tile, and what it fires on, above
 * them while they stand.
 *
 * One dock giving way to the next (a new selection) says so in a single
 * commit, so the board is let back down a frame later, unless the next dock
 * has spoken by then. The page going takes the orders with it: the board is
 * let down at once.
 */
export function useBoardCover(runner: GameRunner): (ordersTop: number | null) => void {
  const release = useRef<number | undefined>(undefined);
  // The cover the board was last told of, and whether the page has gone: a
  // dock that cleans up after the page tells the board nothing more.
  const told = useRef(0);
  const isGone = useRef(false);
  const coverBoard = useCallback(
    (ordersTop: number | null) => {
      if (isGone.current) return;
      window.cancelAnimationFrame(release.current ?? 0);
      const cover = (bottom: number) => {
        told.current = bottom;
        void runner.setBoardCover(bottom).catch((error) => {
          console.warn("The board could not be kept clear of the orders.", error);
        });
      };
      release.current = undefined;
      if (ordersTop === null) {
        release.current = window.requestAnimationFrame(() => {
          release.current = undefined;
          cover(0);
        });
        return;
      }
      const board = runner.host.canvas?.getBoundingClientRect();
      cover(board ? Math.max(0, Math.ceil(board.bottom - ordersTop)) : 0);
    },
    [runner],
  );
  useEffect(() => {
    isGone.current = false;
    return () => {
      // The page's cleanup runs before its docks' own, so the board is let
      // down here, whether or not a dock has said yet that it is closing.
      isGone.current = true;
      window.cancelAnimationFrame(release.current ?? 0);
      release.current = undefined;
      if (told.current === 0) return;
      told.current = 0;
      void runner.setBoardCover(0).catch(() => {});
    };
  }, [runner]);
  return coverBoard;
}

/** {@link useBoardCover} for the targets in reach, and how far they rise over the board's foot. */
export function useTargetsCover(
  board: RefObject<HTMLElement | null>,
  coverBoard: (top: number | null) => void,
): { coverByTargets: (top: number | null) => void; targetsRise: number } {
  const [targetsRise, setTargetsRise] = useState(0);
  const coverByTargets = useCallback(
    (top: number | null) => {
      const foot = board.current?.getBoundingClientRect().bottom;
      setTargetsRise(top === null || foot === undefined ? 0 : Math.max(0, foot - top));
      coverBoard(top);
    },
    [board, coverBoard],
  );
  return { coverByTargets, targetsRise };
}

/**
 * Tells `cover` where what stands over the board's foot begins, on every resize and once more
 * as it lands, its rise being a transform.
 */
export function useCoverReport(
  ref: RefObject<HTMLElement | null>,
  cover: ((top: number | null) => void) | undefined,
): void {
  useEffect(() => {
    const element = ref.current;
    if (!element || !cover) return;
    const measure = () => cover(element.getBoundingClientRect().top);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    window.addEventListener("resize", measure);
    element.addEventListener("animationend", measure);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", measure);
      element.removeEventListener("animationend", measure);
      cover(null);
    };
  }, [cover, ref]);
}
