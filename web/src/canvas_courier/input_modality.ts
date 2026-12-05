/**
 * The kind of input the player last used: a key, a mouse, or a finger.
 *
 * Focus a script moves inherits its ring from wherever the browser thinks the
 * player was last, and the browser's guess is wrong for a menu a click opened:
 * the menu's first order wears the keyboard's ring, and so does the board it
 * hands the keyboard back to, after every move made with a mouse. A surface
 * that moves focus asks this instead, and moves it without a ring unless the
 * keyboard is what the player is using.
 *
 * `mouse` is any pointer that points: a pen hovers and lands where it aims,
 * as a mouse does, so it opens a menu on its order as a click does. `touch`
 * is a finger, which did not ask for a cursor.
 */
export type InputModality = "keyboard" | "mouse" | "touch";

let modality: InputModality = "mouse";
let isListening = false;

/** Keys that only change another key, which say nothing about the hand. */
const MODIFIER_KEYS = new Set(["Alt", "AltGraph", "Control", "Meta", "Shift", "CapsLock"]);

function listen() {
  if (isListening || typeof window === "undefined") return;
  isListening = true;
  window.addEventListener(
    "keydown",
    (event) => {
      // A key held down from before keeps repeating under a click; only a
      // fresh press is the keyboard being used.
      if (!event.repeat && !MODIFIER_KEYS.has(event.key)) modality = "keyboard";
    },
    { capture: true },
  );
  window.addEventListener(
    "pointerdown",
    (event) => {
      modality = event.pointerType === "touch" ? "touch" : "mouse";
    },
    { capture: true },
  );
}

listen();

/** The input the player last used. */
export function inputModality(): InputModality {
  listen();
  return modality;
}

/**
 * Focus options for focus a script moves: a ring only for the keyboard. A key
 * leaves the choice to the browser, which rings what the keyboard reaches.
 */
export function scriptFocusOptions(): FocusOptions {
  return inputModality() === "keyboard"
    ? { preventScroll: true }
    : { preventScroll: true, focusVisible: false };
}
