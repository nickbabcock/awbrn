import { useLayerDismissal } from "@astryxdesign/core/Layer";
import { useEffect, useEffectEvent, useRef, useState } from "react";
import { isKeyedElsewhere } from "#/maps/editor/useEditorShortcuts.ts";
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
function isBoard(target: EventTarget | null): boolean {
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
 * Escape leaves a review ({@link isReviewEscape}), as the bottom layer of the
 * page's shared Escape stack: the page's other layers all stand inside its
 * body, which the review names as its own. With nothing but tooltips open,
 * the press leaves as it comes, before the stack, and goes on to close the
 * tooltip too.
 *
 * A unit read on the board comes before the review ({@link escapeAnswer}).
 *
 * Registered for the page's life, so its place in the stack is the page's
 * first: call it before the page's other layers mount.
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
  /** The press this hook answered as it came, which the stack then passes over. */
  const [answered] = useState(() => new WeakSet<Event>());
  const pressing = useRef<KeyboardEvent | null>(null);
  const answer = (target: EventTarget | null) => {
    const does = escapeAnswer(hasUnitRead(), isBoard(target));
    if (does === "leave") onLeave();
    else if (does === "letGo") onLetGo();
  };
  const answerFirst = useEffectEvent(answer);
  const isPresent = useEffectEvent(() => isReviewing);
  const isAnswered = () => pressing.current !== null && answered.has(pressing.current);
  useLayerDismissal({
    isActive: true,
    // Still present for the press that ended the review as it came, so the
    // stack claims it for the review, and nothing behind takes it too.
    isPresent: () => isReviewing || isAnswered(),
    getContainer: () => document.body,
    onDismiss: () => {
      const press = pressing.current;
      if (!isAnswered() && isReviewEscape(press, isReviewing, layerOpen)) {
        answer(press?.target ?? null);
      }
    },
  });
  useEffect(() => {
    const first = (event: KeyboardEvent) => {
      pressing.current = event;
      if (!isReviewEscape(event, isPresent(), layerOpen)) return;
      answered.add(event);
      answerFirst(event.target);
      // Letting a unit go presses Escape on the board, heard here meanwhile.
      pressing.current = event;
    };
    const last = () => {
      pressing.current = null;
    };
    window.addEventListener("keydown", first, { capture: true });
    window.addEventListener("keydown", last);
    return () => {
      window.removeEventListener("keydown", first, { capture: true });
      window.removeEventListener("keydown", last);
    };
  }, [answered]);
}
