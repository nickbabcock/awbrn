import { useEffect, useEffectEvent, useRef } from "react";
import { isKeyedElsewhere } from "#/canvas_courier/index.ts";
import {
  escapeAnswer,
  isLayerOpen,
  isReviewEscape,
  LAYER_SELECTOR,
  NO_HELD_KEYS,
  reviewKeyDown,
  reviewKeyUp,
  type HeldKeys,
} from "#/matches/components/review_key_rules.ts";

/** Whether this is the board's canvas. */
export function isBoard(target: EventTarget | null): boolean {
  return target instanceof HTMLCanvasElement && target.getAttribute("role") === "application";
}

/**
 * The page's keys while the match is reviewed ({@link reviewKeyDown}), heard
 * before the board's own, so the engine never sees them.
 */
export function useReviewKeys({
  isReviewing,
  onStep,
  onLeave,
}: {
  isReviewing: boolean;
  onStep: (delta: number) => void;
  onLeave: () => void;
}) {
  const held = useRef<HeldKeys>(NO_HELD_KEYS);
  const onKeyDown = useEffectEvent((event: KeyboardEvent) => {
    const { state, isTaken, action } = reviewKeyDown(
      held.current,
      event,
      isKeyedElsewhere(event.target) || layerOpen(),
      isReviewing,
    );
    held.current = state;
    if (!isTaken) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    if (action?.kind === "step") onStep(action.delta);
    else if (action?.kind === "leave") onLeave();
  });
  useEffect(() => {
    const down = (event: KeyboardEvent) => onKeyDown(event);
    const up = (event: KeyboardEvent) => {
      held.current = reviewKeyUp(held.current, event.key);
    };
    window.addEventListener("keydown", down, { capture: true });
    window.addEventListener("keyup", up, { capture: true });
    return () => {
      window.removeEventListener("keydown", down, { capture: true });
      window.removeEventListener("keyup", up, { capture: true });
    };
  }, []);
}

/** Whether a dialog, a menu or the like is open over the page. */
export const layerOpen = () =>
  isLayerOpen(
    // A closed dropdown keeps its list in the page, unseen.
    [...document.querySelectorAll(LAYER_SELECTOR)].filter((layer) => layer.checkVisibility()),
  );

/**
 * Escape leaves a review ({@link isReviewEscape}), unless a layer over the
 * page takes it first. A tooltip closes on the same press. A unit read on the
 * board comes before the review ({@link escapeAnswer}).
 */
export function useReviewEscape({
  isReviewing,
  hasUnitRead,
  onLetGo,
  onLeave,
}: {
  isReviewing: boolean;
  hasUnitRead: () => boolean;
  onLetGo: () => void;
  onLeave: () => void;
}) {
  const onKeyDown = useEffectEvent((event: KeyboardEvent) => {
    if (!isReviewEscape(event, isReviewing, layerOpen)) return;
    const does = escapeAnswer(hasUnitRead(), isBoard(event.target));
    // One press does one thing: the full screen leaves on what is left.
    if (does !== null) event.preventDefault();
    if (does === "leave") onLeave();
    else if (does === "letGo") onLetGo();
  });
  useEffect(() => {
    const down = (event: KeyboardEvent) => onKeyDown(event);
    window.addEventListener("keydown", down, { capture: true });
    return () => window.removeEventListener("keydown", down, { capture: true });
  }, []);
}
