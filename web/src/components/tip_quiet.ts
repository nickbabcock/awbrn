import { useTooltip } from "@astryxdesign/core/Tooltip";
import { useEffect, type ReactNode, type RefCallback } from "react";
import { useStore } from "zustand";
import { createStore } from "zustand/vanilla";

/**
 * Whether the tooltips hold still after `key` is pressed: any key but Tab
 * quiets them. A layer closed from the keyboard hands the focus back to the
 * key that opened it, which is not the viewer reaching for a key. A modifier
 * alone starts a chord, Shift+Tab among them, and changes nothing.
 */
export function isTipQuietAfterKey(quiet: boolean, key: string): boolean {
  if (key === "Shift" || key === "Control" || key === "Alt" || key === "Meta") return quiet;
  return key !== "Tab";
}

/**
 * Whether the tooltips hold still after the pointer moves by `x`, `y`: a
 * move wakes them, but not the move of nothing a layout under a resting
 * pointer makes.
 */
export function isTipQuietAfterMove(quiet: boolean, x: number, y: number): boolean {
  return x === 0 && y === 0 ? quiet : false;
}

const tipQuiet = createStore(() => ({ isQuiet: false }));

function setQuiet(next: (quiet: boolean) => boolean): void {
  const isQuiet = next(tipQuiet.getState().isQuiet);
  if (isQuiet !== tipQuiet.getState().isQuiet) tipQuiet.setState({ isQuiet });
}

let isListening = false;

/** Listens for the keys and the moves that quiet and wake the tooltips, once. */
function listen(): void {
  if (isListening) return;
  isListening = true;
  const capture = { capture: true };
  window.addEventListener(
    "keydown",
    (event) => setQuiet((quiet) => isTipQuietAfterKey(quiet, event.key)),
    capture,
  );
  window.addEventListener(
    "pointermove",
    (event) => setQuiet((quiet) => isTipQuietAfterMove(quiet, event.movementX, event.movementY)),
    capture,
  );
}

/**
 * A key's tooltip that holds still while the tooltips are quiet: shut, and
 * not opened by the focus or the hover that arrive meanwhile. Escape still
 * closes it. `name` is the key's accessible name: a tooltip that only
 * repeats it describes nothing.
 */
export function useQuietTip(
  text: string | undefined,
  name: string,
): { ref: RefCallback<HTMLElement>; describedBy: string | undefined; tip: ReactNode } {
  useEffect(listen, []);
  const quiet = useStore(tipQuiet, (state) => state.isQuiet);
  const tooltip = useTooltip({
    placement: "above",
    isEnabled: text !== undefined,
    isOpen: quiet ? false : undefined,
  });
  return {
    ref: tooltip.ref,
    describedBy:
      text === undefined || text.trim() === name.trim() ? undefined : tooltip.describedBy,
    tip: text === undefined ? null : tooltip.renderTooltip(text),
  };
}
