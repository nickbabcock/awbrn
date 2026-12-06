import { useEffect, useLayoutEffect, useState, type MouseEvent } from "react";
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
 * the end-turn question, which hears every pointer press first. `returns` is
 * the session's count of returns to live as the page opens.
 */
export function useReviewTapGuard(returns: number): { current: TapGuard } {
  const [guard] = useState(() => ({ current: tapGuard(returns) }));
  useEffect(() => {
    const down = (event: PointerEvent) =>
      tell(guard, {
        type: "pointerDown",
        pointerId: event.pointerId,
        isOnBar:
          event.target instanceof Element && event.target.closest(`[${REVIEW_BAR}]`) !== null,
      });
    window.addEventListener("pointerdown", down, { capture: true });
    return () => window.removeEventListener("pointerdown", down, { capture: true });
  }, [guard]);
  return guard;
}

/** What a click on `key` does, by the {@link TapGuard}. */
export function pressGuard(
  guard: { current: TapGuard },
  key: GuardedKey,
  event: MouseEvent<HTMLElement>,
): DockPress {
  const native = event.nativeEvent;
  const pointerId =
    typeof PointerEvent !== "undefined" && native instanceof PointerEvent ? native.pointerId : null;
  return tell(guard, { type: "press", key, detail: event.detail, pointerId });
}

/**
 * The dock's side of the {@link TapGuard}: `returns` is the session's count
 * of returns to live. `settleMs` is what is left of the window, which the
 * dock fades in over; under reduced motion the dock is there at once, and
 * the window still holds.
 */
export function useDockSettle(
  guard: { current: TapGuard } | null,
  returns: number,
  onEndTurnAsk: () => void,
) {
  const [settleMs, setSettleMs] = useState(0);
  useLayoutEffect(() => {
    if (guard === null) return;
    const now = performance.now();
    tell(guard, { type: "returned", returns }, now);
    setSettleMs(Math.max(guard.current.until - now, 0));
  }, [guard, returns]);
  useEffect(() => {
    if (settleMs === 0) return;
    const timer = window.setTimeout(() => setSettleMs(0), settleMs);
    return () => window.clearTimeout(timer);
  }, [settleMs]);
  const onClickCapture = (event: MouseEvent<HTMLElement>) => {
    if (guard === null) return;
    const target = event.target instanceof Element ? event.target : null;
    const key: GuardedKey =
      target?.closest('[aria-disabled="true"]') != null
        ? "dockDisabled"
        : target?.closest(`[${END_TURN_KEY}]`) != null
          ? "dockEndTurn"
          : "dock";
    const press = pressGuard(guard, key, event);
    if (press === "act") return;
    event.preventDefault();
    event.stopPropagation();
    if (press === "ask") onEndTurnAsk();
  };
  return { settleMs, onClickCapture };
}
