import { useEffect, useLayoutEffect, useState, type MouseEvent as ReactMouseEvent } from "react";
import {
  stepTapGuard,
  tapGuard,
  type DockPress,
  type GuardedKey,
  type TapGuard,
  type TapGuardEvent,
} from "#/matches/components/tap_guard.ts";

/** The attribute the review's bar and foot carry, so their presses are known. */
export const REVIEW_BAR = "data-review-bar";

/** The attribute End turn's key carries, so the dock knows its press. */
export const END_TURN_KEY = "data-end-turn";

function tell(guard: { current: TapGuard }, event: TapGuardEvent, now = performance.now()) {
  const { state, press } = stepTapGuard(guard.current, event, now);
  guard.current = state;
  return press;
}

/**
 * The page's {@link TapGuard}, held for its life and shared by the dock and
 * the end-turn question, which hears every pointer press first. It lets go
 * of the second half of a double tap itself, before the key it landed on
 * hears it, so every key the page swaps in is covered. `returns` is the
 * session's count of returns to live as the page opens, on a page with one.
 */
export function useTapGuard(returns = 0): { current: TapGuard } {
  const [guard] = useState(() => ({ current: tapGuard(returns) }));
  useEffect(() => {
    const down = (event: PointerEvent) =>
      tell(guard, {
        type: "pointerDown",
        pointerId: event.pointerId,
        isOnBar:
          event.target instanceof Element && event.target.closest(`[${REVIEW_BAR}]`) !== null,
        place: {
          x: event.clientX,
          y: event.clientY,
          key: keyUnder(event.target),
          isMouse: event.pointerType === "mouse",
        },
      });
    const click = (event: MouseEvent) => {
      const press = tell(guard, {
        type: "click",
        detail: event.detail,
        pointerId: pointerOf(event),
      });
      if (press === "act") return;
      event.preventDefault();
      event.stopPropagation();
    };
    window.addEventListener("pointerdown", down, { capture: true });
    window.addEventListener("click", click, { capture: true });
    return () => {
      window.removeEventListener("pointerdown", down, { capture: true });
      window.removeEventListener("click", click, { capture: true });
    };
  }, [guard]);
  return guard;
}

/** The key a press landed on, whichever part of it was under the pointer. */
function keyUnder(target: EventTarget | null): EventTarget | null {
  return target instanceof Element ? (target.closest("a, button") ?? target) : target;
}

/** The pointer a click came from, or null where the browser does not say. */
function pointerOf(event: MouseEvent): number | null {
  return typeof PointerEvent !== "undefined" && event instanceof PointerEvent
    ? event.pointerId
    : null;
}

/** What a click on `key` does, by the {@link TapGuard}. */
export function pressGuard(
  guard: { current: TapGuard },
  key: GuardedKey,
  event: ReactMouseEvent<HTMLElement>,
): DockPress {
  const pointerId = pointerOf(event.nativeEvent);
  return tell(guard, { type: "press", key, detail: event.detail, pointerId });
}

/** What a dock that takes a review bar's place is told of the review. */
export interface DockSettle {
  guard: { current: TapGuard };
  /** The session's count of returns to live. */
  returns: number;
  /** Put the end-turn question for a press the guard held. */
  onEndTurnAsk: () => void;
}

/**
 * The dock's side of the {@link TapGuard}. `settleMs` is what is left of the
 * window, which the dock fades in over; under reduced motion the dock is there
 * at once, and the window still holds.
 */
export function useDockSettle(settle: DockSettle | undefined) {
  const { guard, returns = 0 } = settle ?? {};
  const [settleMs, setSettleMs] = useState(0);
  useLayoutEffect(() => {
    if (guard === undefined) return;
    const now = performance.now();
    tell(guard, { type: "returned", returns }, now);
    setSettleMs(Math.max(guard.current.until - now, 0));
  }, [guard, returns]);
  useEffect(() => {
    if (settleMs === 0) return;
    const timer = window.setTimeout(() => setSettleMs(0), settleMs);
    return () => window.clearTimeout(timer);
  }, [settleMs]);
  const onClickCapture = (event: ReactMouseEvent<HTMLElement>) => {
    if (settle === undefined) return;
    const target = event.target instanceof Element ? event.target : null;
    const key: GuardedKey =
      target?.closest('[aria-disabled="true"]') != null
        ? "dockDisabled"
        : target?.closest(`[${END_TURN_KEY}]`) != null
          ? "dockEndTurn"
          : "dock";
    const press = pressGuard(settle.guard, key, event);
    if (press === "act") return;
    event.preventDefault();
    event.stopPropagation();
    if (press === "ask") settle.onEndTurnAsk();
  };
  return { settleMs, onClickCapture };
}
