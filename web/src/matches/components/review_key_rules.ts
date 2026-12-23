/** The keys of a board under review and Escape's way out, heard by review_keys.ts. */

/** The keys a held hand drives the board with: the cursor's, select and confirm. */
const HELD_KEYS = new Set(["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Enter", " "]);

/**
 * The keys down, and those held through a return to live. A held arrow steps
 * a reading until it lands live, and still repeating would walk the play
 * cursor, so each key down as a reading ends stays quiet, its repeats let
 * go, until it comes up or is pressed afresh.
 */
export interface HeldKeys {
  readonly down: ReadonlySet<string>;
  readonly quieted: ReadonlySet<string>;
  /** Whether the board was reviewed at the last press. */
  readonly wasReviewing: boolean;
}

export const NO_HELD_KEYS: HeldKeys = { down: new Set(), quieted: new Set(), wasReviewing: false };

/** A key pressed on the page, as the review's keys read it. */
export type PagePress = Pick<
  KeyboardEvent,
  "key" | "repeat" | "altKey" | "ctrlKey" | "metaKey" | "shiftKey" | "defaultPrevented"
>;

export type ReviewKeyAction = { kind: "step"; delta: number } | { kind: "leave" };

/**
 * A key pressed: Left and Right step a reading and End leaves it, unless what
 * has the focus answers keys itself (`isKeyed`). `isTaken`: the press goes no
 * further, the board's own keys included.
 */
export function reviewKeyDown(
  state: HeldKeys,
  press: PagePress,
  isKeyed: boolean,
  isReviewing: boolean,
): { state: HeldKeys; isTaken: boolean; action: ReviewKeyAction | null } {
  const held = heldKeyDown(state, press, isReviewing);
  if (held.isQuiet) return { state: held.state, isTaken: true, action: null };
  const action = isReviewing && !press.defaultPrevented && !isKeyed ? reviewKey(press) : null;
  if (action === null) return { state: held.state, isTaken: false, action: null };
  // An End held down leaves once, as it comes down.
  const once = action.kind === "leave" && press.repeat ? null : action;
  return { state: held.state, isTaken: true, action: once };
}

/** A key released: that key's hand is off it. */
export function reviewKeyUp(state: HeldKeys, key: string): HeldKeys {
  if (!state.down.has(key) && !state.quieted.has(key)) return state;
  return { ...state, down: without(state.down, key), quieted: without(state.quieted, key) };
}

/** Whether this press is a held key's, kept from the live board. */
function heldKeyDown(
  state: HeldKeys,
  press: { key: string; repeat: boolean },
  isReviewing: boolean,
): { state: HeldKeys; isQuiet: boolean } {
  // The reading ended since the last press: the keys held through it go quiet.
  const quieted =
    state.wasReviewing && !isReviewing ? new Set([...state.quieted, ...state.down]) : state.quieted;
  const seen = { ...state, quieted, wasReviewing: isReviewing };
  if (!HELD_KEYS.has(press.key)) return { state: seen, isQuiet: false };
  const down = state.down.has(press.key) ? state.down : new Set([...state.down, press.key]);
  if (!press.repeat) {
    return { state: { ...seen, down, quieted: without(quieted, press.key) }, isQuiet: false };
  }
  return { state: { ...seen, down }, isQuiet: quieted.has(press.key) };
}

function without(keys: ReadonlySet<string>, key: string): ReadonlySet<string> {
  if (!keys.has(key)) return keys;
  const rest = new Set(keys);
  rest.delete(key);
  return rest;
}

/** What a key on the board does while it is under review, if anything. */
function reviewKey(press: PagePress): ReviewKeyAction | null {
  if (press.altKey || press.ctrlKey || press.metaKey || press.shiftKey) return null;
  switch (press.key) {
    case "ArrowRight":
      return { kind: "step", delta: 1 };
    case "ArrowLeft":
      return { kind: "step", delta: -1 };
    case "End":
      return { kind: "leave" };
    default:
      return null;
  }
}

/** What stands over the page that might take Escape before the review. */
export const LAYER_SELECTOR =
  'dialog, [popover], [role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"]';

/** An element {@link LAYER_SELECTOR} found, as far as Escape reads it. */
export interface LayerElement {
  getAttribute(name: string): string | null;
  hasAttribute(name: string): boolean;
  matches(selector: string): boolean;
  /** A dialog's. */
  open?: boolean | undefined;
}

/**
 * Whether something other than a tooltip's own layer stands open over the
 * page: a dialog, a sheet, a menu, or the desktop calculator's panel, each
 * of which takes Escape first. A menu or a listbox inside a shut popover, as
 * a closed dropdown draws one, counts as open: the match page has none.
 */
export function isLayerOpen(layers: Iterable<LayerElement>): boolean {
  return Array.from(layers).some(
    (layer) => layer.getAttribute("role") !== "tooltip" && isShown(layer),
  );
}

function isShown(layer: LayerElement): boolean {
  if (typeof layer.open === "boolean") return layer.open;
  if (!layer.hasAttribute("popover")) return true;
  try {
    return layer.matches(":popover-open");
  } catch {
    // A browser with no popovers has none open.
    return false;
  }
}

/**
 * Whether the review answers an Escape (`press`, or null for a close request
 * the Escape stack hands over with no key behind it): a fresh press nothing
 * took yet, while reviewing, with no layer but tooltips open (`isLayerOpen`,
 * asked only then). A held Escape's repeats leave nothing, so a press that
 * closed a sheet or let a unit go does not go on to leave.
 */
export function isReviewEscape(
  press: Pick<KeyboardEvent, "key" | "repeat" | "defaultPrevented"> | null,
  isReviewing: boolean,
  isLayerOpen: () => boolean,
): boolean {
  const isFresh =
    press === null || (press.key === "Escape" && !press.repeat && !press.defaultPrevented);
  return isFresh && isReviewing && !isLayerOpen();
}

/**
 * What an Escape the review answers does. A unit read comes first: a press
 * on the board reaches the board, which lets it go itself (null); one from
 * anywhere else lets it go here. With none read, the press leaves.
 */
export function escapeAnswer(hasUnitRead: boolean, isOnBoard: boolean): "leave" | "letGo" | null {
  if (!hasUnitRead) return "leave";
  return isOnBoard ? null : "letGo";
}
