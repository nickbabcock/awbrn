import { useAnnounce } from "@astryxdesign/core/hooks";
import { useCallback, useEffect, useEffectEvent, useRef, useState } from "react";
import { useGameStore } from "#/engine/store.ts";
import { formatScale } from "#/matches/components/BoardControls.tsx";
import {
  backToLiveWords,
  cursorWords,
  isSaidByBoard,
  letGoWords,
  playbackWords,
  readerName,
  replayMomentWords,
  refusalWords,
  scaleWords,
  seenActionWords,
  selectionWords,
  touchAimWords,
  turnBegan,
  turnPassedWords,
  turnWords,
} from "#/matches/components/board_announcements.ts";
import type { SeenOutcome, Viewer } from "#/matches/components/transition_summary.ts";
import type { HoveredTile, InspectedUnitReadout } from "#/wasm/awbrn_wasm.js";
import type { LogBoundary } from "#/matches/components/turn_log.ts";
import { passesTurn, type LineReader, type LogLine } from "#/matches/log_line.ts";
import { canZoomWay, markZoomAsked, ZoomNews } from "#/matches/components/zoom_asks.ts";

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
export function BoardAnnouncer({ yourSeat = null }: { yourSeat?: number | null }) {
  useSettledScale();
  useRefusals();
  useCursor(yourSeat);
  useKeyedSelection(yourSeat);
  useSteppingBack(yourSeat);
  return null;
}

/**
 * How long after a key the board answers with a unit picked up for that key
 * to have picked it up.
 */
const PICK_UP_MS = 600;

/**
 * A unit the keyboard picks up, said with the reach the board draws for it.
 * A press on the board lights the same reach and the pointer is on the unit;
 * a key's pick-up is otherwise silent, the cursor having said the tile when
 * it got there. Reading a unit that is not the viewer's to command now shows
 * the same reach, and is said the same way, named by whose it is.
 */
function useKeyedSelection(yourSeat: number | null) {
  const inspected = useGameStore((state) => state.inspectedUnit);
  const announce = useAnnounce({ hasReplace: true });
  const owner = useEffectEvent((unit: InspectedUnitReadout) => readerName(unit, yourSeat));
  const askedAt = useRef(-Infinity);
  const previous = useRef(inspected);
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (isBoard(event.target) && (event.key === "Enter" || event.key === " ")) {
        askedAt.current = performance.now();
      }
    };
    window.addEventListener("keydown", onKey, { capture: true });
    return () => window.removeEventListener("keydown", onKey, { capture: true });
  }, []);
  useEffect(() => {
    const before = previous.current;
    previous.current = inspected;
    if (inspected === null || performance.now() - askedAt.current > PICK_UP_MS) return;
    // The same unit read again, its reach redrawn, was not picked up.
    if (
      before !== null &&
      before.unit === inspected.unit &&
      before.factionCode === inspected.factionCode
    ) {
      return;
    }
    askedAt.current = -Infinity;
    announce(selectionWords(inspected, owner(inspected)));
  }, [announce, inspected]);
}

/**
 * A step back, said: Escape, Back or the close key putting the orders away,
 * and Escape letting the unit go. Both are otherwise silent, and the orders
 * closing takes the keyboard back to the board without a word. The engine
 * says which were a step back: an order chosen closes the orders and lets
 * its unit go once it has acted, and says itself.
 */
function useSteppingBack(yourSeat: number | null) {
  const stepBacks = useGameStore((state) => state.stepBacks);
  const announce = useAnnounce({ hasReplace: true });
  const owner = useEffectEvent((unit: InspectedUnitReadout) => readerName(unit, yourSeat));
  const said = useRef(stepBacks);
  useEffect(() => {
    const before = said.current;
    said.current = stepBacks;
    // Both are said when one report brings both.
    const ordersClosed = stepBacks.orders !== before.orders;
    const letGo = stepBacks.units === before.units ? null : stepBacks.letGo;
    if (!ordersClosed && letGo === null) return;
    announce(letGoWords(ordersClosed, letGo && { unit: letGo.unit, army: owner(letGo) }));
  }, [announce, stepBacks]);
}

/**
 * The scale once a zoom has settled. The readout redraws every frame of a
 * pinch; saying each one would read out every frame. Only a zoom the viewer
 * asked for is said: the board also changes scale on its own, to frame its
 * opening, to fit a screen whose pixel density changed, or to make tiles big
 * enough for a finger, and none of those is news to the person who did
 * nothing.
 */
function useSettledScale() {
  const scale = useGameStore((state) => state.boardView?.scale ?? null);
  const fitScale = useGameStore((state) => state.boardView?.fitScale ?? null);
  const maxScale = useGameStore((state) => state.boardView?.maxScale ?? null);
  const announce = useAnnounce({ hasReplace: true });
  const [news] = useState(() => new ZoomNews());
  useZoomAsks();
  useEffect(() => {
    if (scale === null || fitScale === null || maxScale === null) {
      news.see(null, window.devicePixelRatio);
      return;
    }
    news.see({ scale, fitScale, maxScale }, window.devicePixelRatio);
    const timer = window.setTimeout(() => {
      const said = news.settle(scale);
      if (said !== null) announce(scaleWords(formatScale(said)));
    }, SCALE_SETTLE_MS);
    return () => window.clearTimeout(timer);
  }, [announce, news, scale, fitScale, maxScale]);
}

/**
 * The codes of the zoom keys the board answers, and which way each zooms, by
 * where the key is rather than what it types, as the engine reads them: the
 * keypad's plus and minus do not zoom it.
 */
const ZOOM_CODES = new Map([
  ["Equal", 1],
  ["Minus", -1],
]);

/** Hears the viewer ask the board itself for a zoom: a wheel, a zoom key, or two fingers. */
function useZoomAsks() {
  useEffect(() => {
    // Where each finger on the board is, for which way two of them pinch.
    const fingers = new Map<number, { x: number; y: number }>();
    let spread: number | null = null;
    let pinchWay = 0;
    // An ask the board cannot answer, a zoom past its limits, is no ask.
    const ask = (way: number) => {
      if (canZoomWay(useGameStore.getState().boardView, way)) markZoomAsked();
    };
    const onWheel = (event: WheelEvent) => {
      if (isBoard(event.target)) ask(-Math.sign(event.deltaY));
    };
    const onKey = (event: KeyboardEvent) => {
      // A held key repeats, and the board zooms only on the press.
      if (event.repeat || !isBoard(event.target)) return;
      const way = ZOOM_CODES.get(event.code);
      if (way !== undefined) ask(way);
    };
    /** How far apart the first two fingers are, or null with fewer than two. */
    const spreadOf = () => {
      const [a, b] = [...fingers.values()];
      return a && b ? Math.hypot(a.x - b.x, a.y - b.y) : null;
    };
    const onDown = (event: PointerEvent) => {
      if (!isBoard(event.target)) return;
      fingers.set(event.pointerId, { x: event.clientX, y: event.clientY });
      spread = spreadOf();
    };
    // Fingers spreading zoom in and closing zoom out: a pinch the board
    // cannot follow that way, at its closest or farthest, is no ask.
    const onMove = (event: PointerEvent) => {
      if (!fingers.has(event.pointerId)) return;
      fingers.set(event.pointerId, { x: event.clientX, y: event.clientY });
      const next = spreadOf();
      if (next === null || spread === null) return;
      const way = Math.sign(next - spread);
      spread = next;
      if (way === 0) return;
      pinchWay = way;
      ask(way);
    };
    const onUp = (event: PointerEvent) => {
      if (fingers.size > 1 && pinchWay !== 0) ask(pinchWay);
      fingers.delete(event.pointerId);
      spread = spreadOf();
      if (spread === null) pinchWay = 0;
    };
    window.addEventListener("wheel", onWheel, { capture: true, passive: true });
    window.addEventListener("keydown", onKey, { capture: true });
    window.addEventListener("pointerdown", onDown, { capture: true });
    window.addEventListener("pointermove", onMove, { capture: true, passive: true });
    window.addEventListener("pointerup", onUp, { capture: true });
    window.addEventListener("pointercancel", onUp, { capture: true });
    return () => {
      window.removeEventListener("wheel", onWheel, { capture: true });
      window.removeEventListener("keydown", onKey, { capture: true });
      window.removeEventListener("pointerdown", onDown, { capture: true });
      window.removeEventListener("pointermove", onMove, { capture: true });
      window.removeEventListener("pointerup", onUp, { capture: true });
      window.removeEventListener("pointercancel", onUp, { capture: true });
    };
  }, []);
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

/**
 * The codes of the keys that move the board's cursor or answer the tile it is
 * on, by where the key is, as the engine reads them.
 */
const CURSOR_CODES = new Set([
  "ArrowUp",
  "ArrowDown",
  "ArrowLeft",
  "ArrowRight",
  "KeyW",
  "KeyA",
  "KeyS",
  "KeyD",
  "Numpad8",
  "Numpad2",
  "Numpad4",
  "Numpad6",
  "KeyE",
  "KeyQ",
  "Enter",
  "NumpadEnter",
  "Space",
]);

/** Keys held with another, which neither move the cursor nor the board. */
const MODIFIERS = new Set(["Shift", "Control", "Alt", "Meta"]);

/** How long the keyboard's cursor rests on a tile before the tile is said. */
const CURSOR_SETTLE_MS = 200;

/** How far a finger may travel on the board and still have tapped it. */
const TAP_SLOP_PX = 10;

/**
 * The tile the keyboard's cursor rests on, while the board has the keyboard,
 * and the tile a finger taps, which is the cursor on a phone. A mouse's tile
 * is not said: the hand on the mouse can see it.
 */
function useCursor(yourSeat: number | null) {
  const tile = useGameStore((state) => state.hoveredTile);
  const announce = useAnnounce({ hasReplace: true });
  const owner = useEffectEvent((unit: InspectedUnitReadout) => readerName(unit, yourSeat));
  const isKeyed = useRef(false);
  /** When Enter or Space was last pressed on the board. */
  const pressedAt = useRef(-Infinity);
  /** What the board had open, held, refused and played as that key came down. */
  const pressedOn = useRef<readonly unknown[]>([]);
  useEffect(() => {
    // The finger down on the board, while it stays one tap, and what the
    // board had open and had played when it came down.
    let press: {
      id: number;
      x: number;
      y: number;
      orders: unknown;
      build: unknown;
      aim: unknown;
      held: unknown;
      moments: number;
    } | null = null;
    let timer: number | undefined;
    const onKey = (event: KeyboardEvent) => {
      if (!isBoard(event.target)) return;
      // A zoom moves the board under a resting mouse, and the tile under it
      // with it; only a key that moves the cursor makes its tile the keyboard's.
      if (!MODIFIERS.has(event.key)) isKeyed.current = CURSOR_CODES.has(event.code);
      if (event.key === "Enter" || event.key === " ") {
        pressedAt.current = performance.now();
        pressedOn.current = boardAnswers();
      }
    };
    const onPointer = () => (isKeyed.current = false);
    const onDown = (event: PointerEvent) => {
      onPointer();
      window.clearTimeout(timer);
      // A second finger makes a pinch of it.
      const state = useGameStore.getState();
      press =
        event.pointerType !== "mouse" && press === null && isBoard(event.target)
          ? {
              id: event.pointerId,
              x: event.clientX,
              y: event.clientY,
              orders: state.unitActions,
              build: state.productionOptions,
              aim: state.attackPreview,
              held: state.inspectedUnit,
              moments: state.momentCount,
            }
          : null;
    };
    const onMove = (event: PointerEvent) => {
      onPointer();
      if (
        press?.id === event.pointerId &&
        Math.hypot(event.clientX - press.x, event.clientY - press.y) > TAP_SLOP_PX
      ) {
        press = null;
      }
    };
    // A tap says its tile once the board has taken it, as a key's arrival
    // does, unless the tap did more than point. A tap the board refused says
    // why, with the tile. One that opened orders or a factory's list is said
    // by the window it opened. One made with orders open, or with an aim
    // taken, answered them: it fired, aimed a drop or put them away, and is
    // said by the action, or by the orders. Its tile, read before the action
    // landed, would be said after it, out of date. A tap that takes an aim
    // says the tile and that a second tap there fires; one that picks a unit
    // up says the unit and its reach.
    const onUp = (event: PointerEvent) => {
      if (press?.id !== event.pointerId) return;
      const down = press;
      press = null;
      const refused = useGameStore.getState().refusal?.count ?? 0;
      timer = window.setTimeout(() => {
        const state = useGameStore.getState();
        const opened =
          (state.unitActions !== null && state.unitActions !== down.orders) ||
          (state.productionOptions !== null && state.productionOptions !== down.build) ||
          document.activeElement?.closest('[role="dialog"]') != null;
        const aim = state.attackPreview;
        const isAiming = aim !== null && aim !== down.aim;
        if (
          (!isAiming && (down.orders !== null || down.aim !== null)) ||
          state.hoveredTile === null ||
          (state.refusal?.count ?? 0) !== refused ||
          opened ||
          state.momentCount !== down.moments
        ) {
          return;
        }
        // A tap that picks a unit up says it as a key's pick-up does.
        const picked = state.inspectedUnit;
        if (!isAiming && picked !== null && picked !== down.held) {
          announce(selectionWords(picked, owner(picked)));
          return;
        }
        const words = cursorWords(state.hoveredTile);
        announce(isAiming ? touchAimWords(words) : words);
      }, CURSOR_SETTLE_MS);
    };
    const onCancel = () => (press = null);
    window.addEventListener("keydown", onKey, { capture: true });
    window.addEventListener("pointermove", onMove, { capture: true });
    window.addEventListener("pointerdown", onDown, { capture: true });
    window.addEventListener("pointerup", onUp, { capture: true });
    window.addEventListener("pointercancel", onCancel, { capture: true });
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener("keydown", onKey, { capture: true });
      window.removeEventListener("pointermove", onMove, { capture: true });
      window.removeEventListener("pointerdown", onDown, { capture: true });
      window.removeEventListener("pointerup", onUp, { capture: true });
      window.removeEventListener("pointercancel", onCancel, { capture: true });
    };
  }, [announce]);
  // The tile the keyboard's cursor came to, kept from the moment it arrives,
  // so a tile that changes under a resting cursor is not said again: a unit
  // arriving there says itself as an action, and the cursor would say over
  // it. A tile that changes before the cursor has settled is left to the
  // action too.
  const arrived = useRef<HoveredTile | null>(null);
  useEffect(() => {
    if (tile === null || !isKeyed.current || !isBoard(document.activeElement)) {
      arrived.current = null;
      return;
    }
    const at = arrived.current;
    if (at !== null && at.x === tile.x && at.y === tile.y) return;
    arrived.current = tile;
  }, [tile]);
  useEffect(() => {
    if (tile === null || arrived.current !== tile) return;
    // A key that acted on the tile before its line was said, as Enter picking
    // up a unit, is answered by what it did: the tile is not said after it.
    // One that did nothing there, as Enter on an empty plain, leaves it said.
    const since = performance.now();
    let timer: number | undefined;
    const settle = () => {
      const pressed = pressedAt.current;
      if (pressed >= since) {
        if (isAnswered(pressedOn.current)) return;
        // A key pressed late in the wait may not be answered yet: it gets the
        // same wait from its own press before the tile is said.
        const left = pressed + CURSOR_SETTLE_MS - performance.now();
        if (left > 0) {
          timer = window.setTimeout(settle, left);
          return;
        }
      }
      const shown = useGameStore.getState().hoveredTile;
      if (shown === tile && isKeyed.current && isBoard(document.activeElement)) {
        announce(cursorWords(tile));
      }
    };
    timer = window.setTimeout(settle, CURSOR_SETTLE_MS);
    return () => window.clearTimeout(timer);
  }, [announce, tile]);
}

/** What the board has open, held, refused and played, as the store holds each. */
function boardAnswers(): readonly unknown[] {
  const state = useGameStore.getState();
  return [
    state.unitActions,
    state.productionOptions,
    state.attackPreview,
    state.inspectedUnit,
    state.refusal,
    state.momentCount,
    state.stepBacks,
  ];
}

/** Whether the board has answered a key since `before` was read from it. */
function isAnswered(before: readonly unknown[]): boolean {
  return boardAnswers().some((answer, index) => answer !== before[index]);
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
 * Says the return from a review to the live match, with whose turn it is
 * there: the board changes back without a word otherwise. The review's keys
 * go with the review, and the key that came back with them took the focus
 * along; the board takes the keyboard instead.
 *
 * A review a dropped connection ended is not a return to live: the board is
 * not live until the match comes back, and the connection's own status says
 * so.
 */
export function useBackToLive(
  isReviewing: boolean,
  isConnected: boolean,
  turn: { day: number; name: string; isViewer: boolean } | null,
  focusBoard: () => void,
) {
  const announce = useAnnounce({ hasReplace: true });
  const was = useRef(isReviewing);
  const onReturn = useEffectEvent(() => {
    const active = document.activeElement;
    if (active === null || active === document.body) focusBoard();
    if (isConnected) announce(backToLiveWords(turn));
  });
  useEffect(() => {
    const wasReviewing = was.current;
    was.current = isReviewing;
    if (wasReviewing && !isReviewing) onReturn();
  }, [isReviewing]);
}

/**
 * Says each action of a live match as it lands, the viewer's own included: a
 * Wait chosen from the menu otherwise ends in silence, as the board only
 * draws it. Returns the sayer, for the page that hears the match.
 */
export function useSeenActionAnnouncer(): (
  line: LogLine | null,
  actor: string | null,
  outcome: SeenOutcome | null,
  isBoardPlaying: boolean,
  reader: LineReader,
) => void {
  const announce = useAnnounce({ hasReplace: true });
  return useCallback(
    (
      line: LogLine | null,
      actor: string | null,
      outcome: SeenOutcome | null,
      isBoardPlaying: boolean,
      reader: LineReader,
    ) => {
      if (line === null || isSaidByBoard(line, isBoardPlaying)) return;
      announce(seenActionWords(line, actor, outcome, reader));
    },
    [announce],
  );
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

/** Where a reading of the past stands, as the replay and a match's review report it. */
export interface MomentPosition {
  index: number;
  total: number;
  day: number;
  activePlayerId?: number | null;
  playing?: boolean;
  speed?: number;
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
  useMomentAnnouncer(position, outline, nameOf);
}

/**
 * Says where a reading of the past has got to, as {@link useReplayAnnouncer}
 * does for an archive. `isQuiet` follows the position without saying it, as a
 * live match does while nobody is reading back: its actions say themselves as
 * they land, and the way into a reading is a step from where it stood.
 */
export function useMomentAnnouncer(
  position: MomentPosition | null,
  outline: readonly LogBoundary[] | null,
  nameOf: (playerId: number | null) => string | null,
  isQuiet = false,
  /** The seat reading back, whose own actions and turns are said as its own. */
  viewerSlot: number | null = null,
  /** Who the lines are said to: an archive's, to somebody watching. */
  viewer: Viewer = "watcher",
) {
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
    // A turn began on the way if the seat changed, or the day did. A step
    // that passes the turn always says whose it became, however it was come
    // to, so the same step always reads the same.
    const holder = now.activePlayerId ?? null;
    const isPassed = boundary?.summary ? passesTurn(boundary.summary) : false;
    const holderName = isPassed || turnBegan(from, now) ? name(holder) : null;
    const isOwn = (slot: number | null) => viewerSlot !== null && slot === viewerSlot;
    announce(
      replayMomentWords({
        index: now.index,
        total: now.total,
        day: now.day,
        summary: boundary?.summary ?? null,
        actor: boundary && !isOwn(boundary.actingSlot) ? name(boundary.actingSlot) : null,
        // A unit's owner is the engine's player id, which spells the seat.
        reader: { viewer, names: (owner) => name(Number(owner)) },
        turnHolder: holderName === null ? null : { name: holderName, isViewer: isOwn(holder) },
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
    if (isQuiet) {
      if (pending.current) window.clearTimeout(pending.current.timer);
      pending.current = null;
      return;
    }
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
  }, [announce, index, isQuiet]);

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
