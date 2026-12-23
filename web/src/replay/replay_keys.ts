import { useEffect, useEffectEvent } from "react";

/** What the rules below read of an element. */
export type KeyTarget = Pick<Element, "closest">;

/** Controls and layers that answer the arrows, or any key, themselves. */
const KEYED = [
  "input:not([type=range])",
  "textarea",
  "select",
  "[contenteditable]",
  "dialog",
  '[role="dialog"]',
  '[role="alertdialog"]',
  '[role="menu"]',
  '[role="listbox"]',
  '[role="radiogroup"]',
  '[role="tablist"]',
].join(", ");

/** A key that opens a menu keeps the focus for it. */
const OPENS_MENU = "[aria-haspopup]";
const OPEN_MENU = '[aria-haspopup][aria-expanded="true"]';
const SLIDER = "input[type=range]";

/**
 * Whether a click on `target` gives the board the keyboard back, so the
 * arrows and Space go on driving the replay. A key press on a control, which
 * the browser reports as a click with no count, leaves the focus where the
 * keyboard put it.
 */
export function clickReturnsKeys(clicks: number, target: KeyTarget): boolean {
  return clicks > 0 && target.closest(`${KEYED}, ${OPENS_MENU}`) === null;
}

/**
 * Whether a key pressed on `target`, off the board, is still the board's:
 * Left and Right step the archive from any control with no use for them.
 * Space presses the control that has the focus, so it is the board's only
 * where nothing has it (`isPage`).
 */
export function isBoardKey(
  press: Pick<
    KeyboardEvent,
    "key" | "altKey" | "ctrlKey" | "metaKey" | "shiftKey" | "defaultPrevented"
  >,
  target: KeyTarget,
  isPage: boolean,
): boolean {
  if (press.defaultPrevented) return false;
  // Alt and an arrow is the browser's way back.
  if (press.altKey || press.ctrlKey || press.metaKey || press.shiftKey) return false;
  if (press.key === " ") return isPage;
  if (press.key !== "ArrowLeft" && press.key !== "ArrowRight") return false;
  return target.closest(`${KEYED}, ${OPEN_MENU}, ${SLIDER}`) === null;
}

/**
 * The replay's keys, kept working wherever a click or a Tab leaves the focus
 * ({@link clickReturnsKeys}, {@link isBoardKey}).
 */
export function useReplayKeys(canvas: () => HTMLCanvasElement | null, focusBoard: () => void) {
  const onClick = useEffectEvent((event: MouseEvent) => {
    const { target } = event;
    if (!(target instanceof Element) || !clickReturnsKeys(event.detail, target)) return;
    // What the click opened may have taken the focus already.
    const focused = document.activeElement;
    if (focused === null || focused === document.body || focused.contains(target)) focusBoard();
  });
  const onKey = useEffectEvent((event: KeyboardEvent, sent: Set<string>) => {
    const board = canvas();
    const { target } = event;
    if (board === null || target === board || !(target instanceof Element)) return;
    if (event.type === "keyup") {
      // The board hears the release of each key it heard pressed.
      if (!sent.delete(event.key)) return;
    } else {
      if (!isBoardKey(event, target, target === document.body)) return;
      event.preventDefault();
      sent.add(event.key);
    }
    const { code, key, repeat } = event;
    board.dispatchEvent(new KeyboardEvent(event.type, { cancelable: true, code, key, repeat }));
  });
  useEffect(() => {
    const sent = new Set<string>();
    const click = (event: MouseEvent) => onClick(event);
    const press = (event: KeyboardEvent) => onKey(event, sent);
    window.addEventListener("click", click);
    window.addEventListener("keydown", press);
    window.addEventListener("keyup", press);
    return () => {
      window.removeEventListener("click", click);
      window.removeEventListener("keydown", press);
      window.removeEventListener("keyup", press);
    };
  }, []);
}
