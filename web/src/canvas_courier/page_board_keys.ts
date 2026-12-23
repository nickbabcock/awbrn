import { useEffect, useEffectEvent } from "react";
import { boardOwnsKey } from "./dom_transport";

/** What the rule below reads of an element. */
export type PressTarget = Pick<Element, "closest">;

/** Controls and layers that answer keys themselves. */
const KEYED = [
  "input",
  "textarea",
  "select",
  "[contenteditable]",
  "dialog",
  '[role="dialog"]',
  '[role="alertdialog"]',
  '[role="menu"]',
  '[role="listbox"]',
  '[role="radiogroup"]',
].join(", ");

/**
 * Whether a key pressed off the board is the board's. With nothing focused
 * (`isPage`), as when a match has just opened, every key a board answers is.
 * From a key or a link, only those it has no use for: the next unit, the one
 * before, and the end of the turn.
 */
export function isBoardPress(
  press: Pick<
    KeyboardEvent,
    "key" | "altKey" | "ctrlKey" | "metaKey" | "shiftKey" | "defaultPrevented"
  >,
  target: PressTarget,
  isPage: boolean,
): boolean {
  if (press.defaultPrevented || press.altKey || target.closest(KEYED) !== null) return false;
  if (press.key === "Enter" && (press.ctrlKey || press.metaKey)) return true;
  if (press.ctrlKey || press.metaKey) return false;
  if (/^[eq]$/i.test(press.key)) return true;
  if (!isPage) return false;
  return boardOwnsKey(press) || /^(enter|[wasd]|[=-])$/i.test(press.key);
}

/**
 * Give the board the keys pressed before anything has the focus: the first
 * one moves the focus to the board and is played on it.
 */
export function usePageBoardKeys(
  canvas: () => HTMLCanvasElement | null,
  isLayerOpen: () => boolean,
) {
  const onKey = useEffectEvent((event: KeyboardEvent) => {
    const board = canvas();
    const { target } = event;
    if (board === null || target === board || !(target instanceof HTMLElement)) return;
    const isPage = target.tabIndex < 0;
    if (!isBoardPress(event, target, isPage) || isLayerOpen()) return;
    event.preventDefault();
    board.focus({ preventScroll: true });
    const { code, ctrlKey, key, metaKey, repeat, shiftKey } = event;
    const press = (pressed: { code: string; key: string; repeat?: boolean }) =>
      board.dispatchEvent(
        new KeyboardEvent("keydown", { cancelable: true, ctrlKey, metaKey, shiftKey, ...pressed }),
      );
    // The board counts a held key from its own press, which the page took.
    if (ctrlKey) press({ code: "ControlLeft", key: "Control" });
    if (metaKey) press({ code: "MetaLeft", key: "Meta" });
    press({ code, key, repeat });
  });
  useEffect(() => {
    const press = (event: KeyboardEvent) => onKey(event);
    window.addEventListener("keydown", press);
    return () => window.removeEventListener("keydown", press);
  }, []);
}
