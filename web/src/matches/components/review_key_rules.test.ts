import { describe, expect, it } from "vitest";
import {
  escapeAnswer,
  isLayerOpen,
  isReviewEscape,
  NO_HELD_KEYS,
  reviewKeyDown,
  reviewKeyUp,
  type HeldKeys,
  type PagePress,
} from "#/matches/components/review_key_rules.ts";

/**
 * The keys of a board under review, pressed on the board's canvas, with what
 * the review did and what reached the board, in order.
 */
function board({ isReviewing = true } = {}) {
  let held: HeldKeys = NO_HELD_KEYS;
  let reviewing = isReviewing;
  const did: string[] = [];
  const heard: string[] = [];
  const press = (
    key: string,
    { isOnBoard = true, ...options }: Partial<PagePress> & { isOnBoard?: boolean } = {},
  ) => {
    const event: PagePress = {
      key,
      repeat: false,
      altKey: false,
      ctrlKey: false,
      metaKey: false,
      shiftKey: false,
      defaultPrevented: false,
      ...options,
    };
    const { state, isTaken, action } = reviewKeyDown(held, event, isOnBoard, reviewing);
    held = state;
    if (action?.kind === "step") did.push(`step ${action.delta}`);
    if (action?.kind === "leave") did.push("leave");
    if (!isTaken) heard.push(key);
    return isTaken;
  };
  return {
    did,
    heard,
    press,
    hold: (key: string) => press(key, { repeat: true }),
    release(key: string) {
      held = reviewKeyUp(held, key);
    },
    set isReviewing(value: boolean) {
      reviewing = value;
    },
  };
}

describe("the keys of a board under review", () => {
  it("step with Left and Right, and go back with End, before the board hears them", () => {
    const keys = board();
    expect(keys.press("ArrowLeft")).toBe(true);
    expect(keys.hold("ArrowRight")).toBe(true);
    expect(keys.press("End")).toBe(true);
    // An End held down leaves once, and the board never hears it.
    expect(keys.hold("End")).toBe(true);
    expect(keys.press("ArrowUp")).toBe(false);
    expect(keys.did).toEqual(["step -1", "step 1", "leave"]);
    expect(keys.heard).toEqual(["ArrowUp"]);
  });

  it("leave a chord, a press taken already, one off the board, and a live board's to the page", () => {
    const keys = board();
    keys.press("ArrowRight", { shiftKey: true });
    keys.press("ArrowRight", { ctrlKey: true });
    keys.press("ArrowLeft", { defaultPrevented: true });
    keys.press("End", { isOnBoard: false });
    expect(keys.did).toEqual([]);
    expect(keys.heard).toEqual(["ArrowRight", "ArrowRight", "ArrowLeft", "End"]);
    const live = board({ isReviewing: false });
    live.press("ArrowRight");
    live.press("End");
    expect(live.did).toEqual([]);
  });

  it("keep each key held through the return to live from the live board until that key is let go", () => {
    const keys = board();
    keys.press("ArrowRight");
    keys.hold("ArrowRight");
    // Enter is no review key: the board hears it, and lets it be.
    keys.press("Enter");
    keys.isReviewing = false;
    // The first press that sees the review gone is quiet already.
    expect(keys.hold("ArrowRight")).toBe(true);
    expect(keys.hold("Enter")).toBe(true);
    // Another key let go frees neither.
    keys.release("Escape");
    expect(keys.hold("ArrowRight")).toBe(true);
    keys.release("Enter");
    expect(keys.hold("ArrowRight")).toBe(true);
    expect(keys.heard).toEqual(["Enter"]);
    keys.release("ArrowRight");
    expect(keys.hold("ArrowRight")).toBe(false);
    expect(keys.heard).toEqual(["Enter", "ArrowRight"]);
    expect(keys.did).toEqual(["step 1", "step 1"]);
  });

  it("take a fresh press after a return at once, and a key pressed afresh is not held", () => {
    const keys = board();
    keys.press("Enter");
    keys.isReviewing = false;
    keys.press("ArrowUp");
    keys.press("Enter");
    keys.hold("Enter");
    expect(keys.heard).toEqual(["Enter", "ArrowUp", "Enter", "Enter"]);
  });

  it("quiet only the keys a hand drives the board with", () => {
    const keys = board();
    keys.press("a");
    keys.isReviewing = false;
    expect(keys.hold("a")).toBe(false);
  });
});

/** An element the layer query found: `popover` open or shut, a dialog's `open`, a `role`. */
function layer({
  role = null,
  popover,
  open,
}: {
  role?: string | null;
  popover?: boolean;
  open?: boolean;
}) {
  return {
    getAttribute: (name: string) => (name === "role" ? role : null),
    hasAttribute: (name: string) => name === "popover" && popover !== undefined,
    matches: (selector: string) => selector === ":popover-open" && popover === true,
    open,
  };
}

const SHEET = layer({ role: "dialog" });
const TIP = layer({ role: "tooltip", popover: true });

describe("Escape in a review", () => {
  const ESCAPE = { key: "Escape", repeat: false, defaultPrevented: false };
  it.each([
    ["leaves on a fresh Escape, with only a tooltip open", ESCAPE, true, [TIP], true],
    ["is the bottom layer under a sheet", ESCAPE, true, [SHEET], false],
    ["waits under the calculator's open panel", ESCAPE, true, [layer({ popover: true })], false],
    [
      "passes a shut popover and a shut dialog",
      ESCAPE,
      true,
      [layer({ popover: false }), layer({ open: false })],
      true,
    ],
    ["waits under an open dialog", ESCAPE, true, [layer({ open: true })], false],
    ["leaves nothing on a held Escape's repeats", { ...ESCAPE, repeat: true }, true, [], false],
    ["leaves a press something took", { ...ESCAPE, defaultPrevented: true }, true, [], false],
    ["answers no other key", { ...ESCAPE, key: "End" }, true, [], false],
    ["answers nothing at live", ESCAPE, false, [], false],
    ["answers a close request the stack hands over", null, true, [], true],
    ["leaves a close request to a sheet open", null, true, [SHEET], false],
  ])("%s", (_, press, isReviewing, layers, expected) => {
    expect(isReviewEscape(press, isReviewing, () => isLayerOpen(layers))).toBe(expected);
  });

  it.each([
    ["lets go of a unit read, from off the board", true, false, "letGo"],
    ["leaves a unit read on the board to the board, which lets it go", true, true, null],
    ["leaves with no unit read", false, true, "leave"],
  ] as const)("%s", (_, hasUnitRead, isOnBoard, expected) => {
    expect(escapeAnswer(hasUnitRead, isOnBoard)).toBe(expected);
  });
});
