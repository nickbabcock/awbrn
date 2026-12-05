import { useAnnounce } from "@astryxdesign/core/hooks";
import { useEffect, useEffectEvent, useRef } from "react";
import { useGameStore } from "#/engine/store.ts";
import { formatScale } from "#/matches/components/BoardControls.tsx";
import {
  cursorWords,
  playbackWords,
  replayMomentWords,
  refusalWords,
  scaleWords,
  turnBegan,
  turnPassedWords,
  turnWords,
} from "#/matches/components/board_announcements.ts";
import type { LogBoundary } from "#/matches/components/turn_log.ts";

/** How long the scale holds still before it is announced. */
const SCALE_SETTLE_MS = 500;

/**
 * What every board says that it only draws: a zoom once it settles, a tile
 * it would not send a unit to, and the tile the keyboard's cursor rests on.
 * The page says the turns.
 *
 * What each has said is forgotten when the store is reset for the next
 * board, so the next board's first news is not taken for old news.
 */
export function BoardAnnouncer() {
  useSettledScale();
  useRefusals();
  useCursor();
  return null;
}

/**
 * The scale once a zoom has settled. The readout redraws every frame of a
 * pinch; saying each one would read out every frame.
 */
function useSettledScale() {
  const scale = useGameStore((state) => state.boardView?.scale ?? null);
  const announce = useAnnounce({ hasReplace: true });
  const said = useRef<number | null>(null);
  useEffect(() => {
    if (scale === null) {
      said.current = null;
      return;
    }
    // The opening scale is not news.
    if (said.current === null) {
      said.current = scale;
      return;
    }
    const timer = window.setTimeout(() => {
      if (said.current === scale) return;
      said.current = scale;
      announce(scaleWords(formatScale(scale)));
    }, SCALE_SETTLE_MS);
    return () => window.clearTimeout(timer);
  }, [announce, scale]);
}

function useRefusals() {
  const refusal = useGameStore((state) => state.refusal);
  const announce = useAnnounce({ hasReplace: true });
  const said = useRef(refusal?.count ?? 0);
  useEffect(() => {
    if (refusal === null) {
      said.current = 0;
      return;
    }
    if (refusal.count === said.current) return;
    said.current = refusal.count;
    announce(refusalWords(refusal));
  }, [announce, refusal]);
}

/** How long the keyboard's cursor rests on a tile before the tile is said. */
const CURSOR_SETTLE_MS = 200;

/**
 * The tile the keyboard's cursor rests on, while the board has the keyboard.
 * A pointer's tile is not said: the hand on the mouse can see it.
 */
function useCursor() {
  const tile = useGameStore((state) => state.hoveredTile);
  const announce = useAnnounce({ hasReplace: true });
  const isKeyed = useRef(false);
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (isBoard(event.target)) isKeyed.current = true;
    };
    const onPointer = () => (isKeyed.current = false);
    window.addEventListener("keydown", onKey, { capture: true });
    window.addEventListener("pointermove", onPointer, { capture: true });
    window.addEventListener("pointerdown", onPointer, { capture: true });
    return () => {
      window.removeEventListener("keydown", onKey, { capture: true });
      window.removeEventListener("pointermove", onPointer, { capture: true });
      window.removeEventListener("pointerdown", onPointer, { capture: true });
    };
  }, []);
  useEffect(() => {
    if (tile === null || !isKeyed.current || !isBoard(document.activeElement)) return;
    const timer = window.setTimeout(() => {
      if (isKeyed.current && isBoard(document.activeElement)) announce(cursorWords(tile));
    }, CURSOR_SETTLE_MS);
    return () => window.clearTimeout(timer);
  }, [announce, tile]);
}

/** Whether this is the board's canvas. */
function isBoard(target: EventTarget | null): boolean {
  return target instanceof HTMLCanvasElement && target.getAttribute("role") === "application";
}

/**
 * Whose turn it is now. `key` changes when the turn passes, and only then;
 * `scope` is the match, so another match's opening is not a turn passing.
 */
export interface TurnNow {
  key: string;
  scope: string;
  day: number;
  name: string;
  isViewer: boolean;
}

/**
 * How long a turn change holds still before it is said. The match sends the
 * new seat and the new day apart; saying the first would name the wrong day.
 */
const TURN_SETTLE_MS = 250;

/**
 * Says each turn change of a live match. The turn the page opened on is in
 * its heading already, so only a change is said.
 */
export function useTurnAnnouncer(turn: TurnNow | null) {
  const announce = useAnnounce({ hasReplace: true });
  const said = useRef<TurnNow | null>(null);
  const key = turn?.key ?? null;
  const latest = useRef(turn);
  latest.current = turn;
  const scope = turn?.scope ?? null;
  useEffect(() => {
    if (key === null) return;
    const timer = window.setTimeout(() => {
      const now = latest.current;
      if (now === null) return;
      const previous = said.current;
      said.current = now;
      if (previous === null || previous.scope !== now.scope || previous.key === now.key) return;
      announce(turnPassedWords(previous, now));
    }, TURN_SETTLE_MS);
    return () => window.clearTimeout(timer);
  }, [announce, key, scope]);
}

/**
 * How long a replay must hold still before a run of moves is said. A held
 * key or a dragged scrubber passes many moments; only where it stops is news.
 */
const REPLAY_SETTLE_MS = 300;

interface ReplayAt {
  index: number;
  day: number;
  activePlayerId: number | null;
}

/**
 * Says where a replay has got to. A single step is said at once, as its log
 * line says it. Steps that keep coming, or a jump, are said once they stop:
 * the last moment only, and the turn that began on the way, in one sentence.
 */
export function useReplayAnnouncer(
  outline: readonly LogBoundary[] | null,
  nameOf: (playerId: number | null) => string | null,
) {
  const position = useGameStore((state) => state.replayPosition);
  const announce = useAnnounce({ hasReplace: true });
  const last = useRef<ReplayAt | null>(null);
  /** Where the moves being waited out began, and the wait, while one runs. */
  const pending = useRef<{ from: ReplayAt; timer: number } | null>(null);
  /** When the last move came. */
  const movedAt = useRef(-Infinity);
  const latest = useRef({ outline, nameOf, position });
  latest.current = { outline, nameOf, position };

  const say = useEffectEvent((from: ReplayAt) => {
    const { outline: lines, nameOf: name, position: now } = latest.current;
    if (now === null) return;
    const boundary = lines?.[now.index];
    const turnHolder = turnBegan(from, now) ? name(now.activePlayerId ?? null) : null;
    announce(
      replayMomentWords({
        index: now.index,
        total: now.total,
        day: now.day,
        summary: boundary?.summary ?? null,
        actor: boundary ? name(boundary.actingSlot) : null,
        turnHolder,
        isDaySaid: now.index !== from.index + 1,
        isPositionSaid: !isScrubberFocused(),
      }),
    );
  });

  useEffect(() => () => window.clearTimeout(pending.current?.timer), []);

  const index = position?.index ?? null;
  useEffect(() => {
    const now = latest.current.position;
    if (now === null || index === null) {
      last.current = null;
      if (pending.current) window.clearTimeout(pending.current.timer);
      pending.current = null;
      return;
    }
    const previous = last.current;
    last.current = { index, day: now.day, activePlayerId: now.activePlayerId ?? null };
    // The archive opening is the page's own news.
    if (previous === null || previous.index === index) return;
    const at = performance.now();
    const isRun = at - movedAt.current < REPLAY_SETTLE_MS;
    movedAt.current = at;
    // An archive playing itself would say every action over the last; it
    // says each turn as it begins instead, by the same test as a step.
    if (now.playing) {
      const holder = turnBegan(previous, now)
        ? latest.current.nameOf(now.activePlayerId ?? null)
        : null;
      if (holder !== null) announce(turnWords({ day: now.day, name: holder, isViewer: false }));
      return;
    }
    const waiting = pending.current;
    if (waiting === null && !isRun && index === previous.index + 1) {
      say(previous);
      return;
    }
    if (waiting) window.clearTimeout(waiting.timer);
    const from = waiting?.from ?? previous;
    pending.current = {
      from,
      timer: window.setTimeout(() => {
        pending.current = null;
        say(from);
      }, REPLAY_SETTLE_MS),
    };
  }, [announce, index]);

  // Playing, pausing and the pace, once the archive is open.
  const playing = position?.playing ?? null;
  const speed = position?.speed ?? null;
  const playback = useRef<{ playing: boolean; speed: number } | null>(null);
  useEffect(() => {
    if (playing === null || speed === null) {
      playback.current = null;
      return;
    }
    const previous = playback.current;
    playback.current = { playing, speed };
    // A step still settling when play starts is passed: the play is the news.
    if (playing && pending.current) {
      window.clearTimeout(pending.current.timer);
      pending.current = null;
    }
    if (previous === null) return;
    const words = playbackWords(previous, { playing, speed });
    if (words !== null) announce(words);
  }, [announce, playing, speed]);
}

/** Whether the replay's scrubber has the keyboard, which says `k of n` itself. */
function isScrubberFocused(): boolean {
  const focused = document.activeElement;
  return (
    (focused instanceof HTMLInputElement && focused.type === "range") ||
    focused?.getAttribute("role") === "slider"
  );
}
