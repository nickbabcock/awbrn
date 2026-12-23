import { describe, expect, it } from "vitest";
import {
  DOCK_SETTLE_MS,
  DOUBLE_TAP_MS,
  PRESS_KEPT_MS,
  SAME_PLACE_MOUSE_PX,
  SAME_PLACE_PX,
  stepTapGuard,
  tapGuard,
  type GuardedKey,
  type TapGuard,
  type TapGuardEvent,
} from "#/matches/components/tap_guard.ts";

type Key = "Back to live" | "Calculator" | "End turn" | "Keep playing";

/** One place and key for every press: what is under it is told by the page. */
const PLACE = { x: 0, y: 0, key: null, isMouse: false };

/**
 * A live match on a phone, as the page's guard hears it: the review bar while
 * reading, the dock that takes its place at live, and the end-turn question,
 * with what each press did, in order. Times are ms on the page's clock.
 */
function phone({ isEndTurnDisabled = false } = {}) {
  let guard: TapGuard = tapGuard(0);
  let returns = 0;
  let isReviewing = true;
  let isAsking = false;
  const did: string[] = [];
  const tell = (event: TapGuardEvent, at: number) => {
    const { state, press } = stepTapGuard(guard, event, at);
    guard = state;
    return press;
  };

  /** The key a press on `key` lands on: the question's while it is open, the dock's otherwise. */
  const keyOf = (key: Key): GuardedKey => {
    if (isAsking) return key === "Keep playing" ? "keepPlaying" : "questionEndTurn";
    if (key !== "End turn") return "dock";
    return isEndTurnDisabled ? "dockDisabled" : "dockEndTurn";
  };

  /** A click on `key` from `pointerId` with the count `detail`, after its pointer came down. */
  const click = (key: Key, detail: number, pointerId: number | null, at: number) => {
    if (isReviewing) {
      expect(key).toBe("Back to live");
      did.push("exit");
      return;
    }
    const press = tell({ type: "press", key: keyOf(key), detail, pointerId }, at);
    if (isAsking) {
      if (key === "Keep playing") {
        isAsking = false;
        did.push("close");
      } else if (press === "act") {
        did.push("confirm");
      }
      return;
    }
    if (press === "ask") {
      isAsking = true;
      did.push("ask");
    } else if (press === "act" && !(key === "End turn" && isEndTurnDisabled)) {
      did.push(key === "End turn" ? "endTurn" : "calculator");
    }
  };

  return {
    did,
    /** A tap at `at` with the first finger: it comes down, then the click. */
    tap(at: number, key: Key) {
      tell({ type: "pointerDown", pointerId: 1, isOnBar: isReviewing, place: PLACE }, at);
      click(key, 1, 1, at);
    },
    /** Finger `pointerId` comes down at `at`, off the bar, and stays down. */
    down(at: number, pointerId: number) {
      tell({ type: "pointerDown", pointerId, isOnBar: false, place: PLACE }, at);
    },
    /** The click of finger `pointerId`, let go at `at`; null for a browser that names none. */
    click(at: number, key: Key, pointerId: number | null) {
      click(key, 1, pointerId, at);
    },
    /** A press from the keyboard, a switch or a screen reader: a click with no count. */
    press(at: number, key: Key, pointerId: number | null = -1) {
      click(key, 0, pointerId, at);
    },
    /** The session's answer lands at `at`: the dock is back. */
    land(at: number) {
      isReviewing = false;
      returns += 1;
      tell({ type: "returned", returns }, at);
      return Math.max(guard.until - at, 0);
    },
    /** The dock drawn again at `at`, the session unchanged, as on a resize. */
    redraw(at: number) {
      tell({ type: "returned", returns }, at);
    },
    /** A press at `at` on the desktop foot, which stays at live. */
    footDown(at: number) {
      tell({ type: "pointerDown", pointerId: 1, isOnBar: true, place: PLACE }, at);
    },
    /** The page opens the question itself, as for what the turn leaves. */
    ask() {
      isAsking = true;
    },
  };
}

describe("the dock come back from a review", () => {
  it("holds a second from the bar's last press", () => {
    expect(DOCK_SETTLE_MS).toBe(1000);
    const match = phone();
    match.tap(1000, "Back to live");
    match.land(1100);
    match.tap(1999, "Calculator");
    expect(match.did).toEqual(["exit"]);
    // The held tap holds the window a second on from it.
    match.tap(2998, "Calculator");
    expect(match.did).toEqual(["exit"]);
    match.tap(3998, "Calculator");
    expect(match.did).toEqual(["exit", "calculator"]);
  });

  it("never ends a turn with nothing left in it for three taps 250 to 300 ms apart over the exit", () => {
    const match = phone();
    match.tap(1000, "Back to live");
    // The answer comes before the next tap, which lands on End turn.
    match.land(1100);
    match.tap(1280, "End turn");
    expect(match.did).toEqual(["exit", "ask"]);
    // The third tap lands on the question, whose End turn lets it go.
    match.tap(1560, "End turn");
    match.tap(1850, "End turn");
    expect(match.did).toEqual(["exit", "ask"]);
  });

  it("ends the window a second after the bar's last press, the answer come late", () => {
    const match = phone();
    match.tap(1000, "Back to live");
    match.tap(1700, "Back to live");
    match.land(2600);
    match.tap(2750, "Calculator");
    match.tap(2760, "End turn");
    expect(match.did).toEqual(["exit", "exit", "calculator", "endTurn"]);
  });

  it("never ends the turn for six taps 280 ms apart, alternating End turn and Keep playing", () => {
    const match = phone();
    match.tap(1000, "Back to live");
    match.land(1100);
    // The thumb stays put: End turn under it on the dock, Keep playing under
    // it on the question the dock asks.
    match.tap(1280, "End turn");
    match.tap(1560, "Keep playing");
    match.tap(1840, "End turn");
    match.tap(2120, "Keep playing");
    match.tap(2400, "End turn");
    expect(match.did).toEqual(["exit", "ask", "close", "ask", "close", "ask"]);
    // A tap held on the question's End turn holds the window too.
    match.tap(3300, "End turn");
    expect(match.did).not.toContain("confirm");
    // After a real pause, a deliberate tap ends the turn.
    match.tap(4400, "End turn");
    expect(match.did).toEqual(["exit", "ask", "close", "ask", "close", "ask", "confirm"]);
  });

  it("takes a slow tap on the dock after a burst of guarded taps", () => {
    const match = phone();
    match.tap(1000, "Back to live");
    match.land(1100);
    match.tap(1280, "Calculator");
    match.tap(1560, "Calculator");
    match.tap(1840, "End turn");
    match.tap(2120, "Keep playing");
    expect(match.did).toEqual(["exit", "ask", "close"]);
    // Within a second of the last tap, still held; past it, the viewer's.
    match.tap(3000, "Calculator");
    expect(match.did).toEqual(["exit", "ask", "close"]);
    match.tap(4100, "End turn");
    expect(match.did).toEqual(["exit", "ask", "close", "endTurn"]);
  });

  it("holds the End turn of a question the keyboard opened, tapped inside the window", () => {
    const match = phone();
    match.tap(1000, "Back to live");
    match.land(1050);
    // A key on the dock acts at once; here it opens the question unguarded,
    // as one for what the turn leaves would be.
    match.press(1100, "End turn");
    expect(match.did).toEqual(["exit", "endTurn"]);
    match.ask();
    match.tap(1500, "End turn");
    expect(match.did).toEqual(["exit", "endTurn"]);
    match.tap(2600, "End turn");
    expect(match.did).toEqual(["exit", "endTurn", "confirm"]);

    // Its Keep playing, tapped inside the window, holds the window open too.
    const again = phone();
    again.tap(1000, "Back to live");
    again.land(1050);
    again.press(1100, "End turn");
    again.ask();
    again.tap(1800, "Keep playing");
    again.tap(2300, "End turn");
    expect(again.did).toEqual(["exit", "endTurn", "close", "ask"]);
  });

  it("takes a press from the keyboard, a switch or a screen reader at once", () => {
    const match = phone();
    match.tap(1000, "Back to live");
    match.land(1050);
    match.press(1100, "End turn");
    // From a browser that names no pointer for a click.
    match.press(1100, "Calculator", null);
    expect(match.did).toEqual(["exit", "endTurn", "calculator"]);
  });

  it("leaves a press on a key marked disabled to the key, which refuses it, and asks nothing", () => {
    const match = phone({ isEndTurnDisabled: true });
    match.tap(1000, "Back to live");
    match.land(1050);
    match.tap(1200, "End turn");
    expect(match.did).toEqual(["exit"]);
    // Refused, it holds no window open: the next tap past the first is the viewer's.
    match.tap(2100, "Calculator");
    expect(match.did).toEqual(["exit", "calculator"]);
  });

  it("opens no window for a dock drawn again with no new return, as on a resize", () => {
    const match = phone();
    match.tap(1000, "Back to live");
    match.land(1050);
    match.tap(1100, "Calculator");
    expect(match.did).toEqual(["exit"]);
    // The window narrows: the dock is drawn afresh, the session unchanged.
    match.redraw(1150);
    match.tap(1200, "Calculator");
    expect(match.did).toEqual(["exit"]);
    match.tap(2250, "Calculator");
    expect(match.did).toEqual(["exit", "calculator"]);
    match.redraw(2255);
    match.tap(2260, "Calculator");
    expect(match.did).toEqual(["exit", "calculator", "calculator"]);
  });

  it("opens no window for a press on the desktop foot at live, the dock drawn again after it", () => {
    const match = phone();
    match.tap(1000, "Back to live");
    match.land(1050);
    // Long after, a press on the foot, which stays at live on a desktop.
    match.footDown(3000);
    match.redraw(3050);
    match.tap(3100, "Calculator");
    expect(match.did).toEqual(["exit", "calculator"]);
  });

  it("fades the dock in over what is left of the window", () => {
    const match = phone();
    match.tap(1000, "Back to live");
    expect(match.land(1280)).toBe(720);
    // An answer that comes after the window has nothing left to fade over.
    const late = phone();
    late.tap(1000, "Back to live");
    expect(late.land(2100)).toBe(0);
  });
});

describe("a dock that did not come back from a review", () => {
  it("opens no window for the returns counted before the page opened", () => {
    let guard = tapGuard(3);
    guard = stepTapGuard(
      guard,
      { type: "pointerDown", pointerId: 1, isOnBar: true, place: PLACE },
      1000,
    ).state;
    guard = stepTapGuard(guard, { type: "returned", returns: 3 }, 1100).state;
    guard = stepTapGuard(
      guard,
      { type: "pointerDown", pointerId: 1, isOnBar: false, place: PLACE },
      1200,
    ).state;
    const click = { type: "press", key: "dock", detail: 1, pointerId: 1 } as const;
    expect(stepTapGuard(guard, click, 1200).press).toBe("act");
  });
});

describe("presses that overlap", () => {
  it("asks for a press begun inside the window, though another pointer came down after it", () => {
    const match = phone();
    match.tap(1000, "Back to live");
    match.land(1100);
    // A finger comes down on End turn inside the window; another comes down
    // after the window, before the first lets go.
    match.down(1500, 2);
    match.down(2100, 3);
    match.click(2150, "End turn", 2);
    expect(match.did).toEqual(["exit", "ask"]);
  });

  it("takes a press begun after the window, though a pointer that came down inside it is still down", () => {
    const match = phone();
    match.tap(1000, "Back to live");
    match.land(1100);
    match.down(1500, 2);
    match.down(2100, 3);
    match.click(2150, "Calculator", 3);
    expect(match.did).toEqual(["exit", "calculator"]);
  });

  it("holds the window from the held press's own start", () => {
    const match = phone();
    match.tap(1000, "Back to live");
    match.land(1100);
    match.down(1900, 2);
    match.down(2950, 3);
    match.click(3000, "Calculator", 2);
    // Held from 1900, the window runs to 2900: the press at 2950 is the viewer's.
    match.click(3050, "Calculator", 3);
    expect(match.did).toEqual(["exit", "calculator"]);
  });

  it("judges a click that names no pointer by the last press, as before", () => {
    const match = phone();
    match.tap(1000, "Back to live");
    match.land(1100);
    match.down(1500, 2);
    match.click(1550, "Calculator", null);
    match.down(2600, 3);
    match.click(2650, "Calculator", null);
    expect(match.did).toEqual(["exit", "calculator"]);
  });
});

describe("the presses the guard keeps", () => {
  it("lets a click act whose pointer came down more than a minute before", () => {
    const match = phone();
    // A finger rests on the dock's edge, then the thumb taps the bar.
    match.down(0, 7);
    match.tap(PRESS_KEPT_MS + 1000, "Back to live");
    match.land(PRESS_KEPT_MS + 1100);
    match.click(PRESS_KEPT_MS + 1500, "Calculator", 7);
    expect(match.did).toEqual(["exit", "calculator"]);
  });

  it("lets a press begun inside the window act once it has been held a minute", () => {
    const match = phone();
    match.tap(1000, "Back to live");
    match.land(1100);
    // Fingers come down inside the window, and no press follows them.
    match.down(1500, 2);
    match.down(1600, 3);
    match.click(PRESS_KEPT_MS + 1501, "End turn", 2);
    // A browser that names no pointer judges by the last press, kept as long.
    match.click(PRESS_KEPT_MS + 1601, "End turn", null);
    expect(match.did).toEqual(["exit", "endTurn", "endTurn"]);
  });
});

describe("the second half of a double tap", () => {
  /** Presses as [ms, x, key], and which of their clicks reached a key. */
  function clicks(
    presses: readonly (readonly [at: number, x: number, key: string])[],
    { detail = 1, isMouse = false, pointerId = 1 as number | null } = {},
  ): string[] {
    let guard = tapGuard(0);
    const reached: string[] = [];
    for (const [at, x, key] of presses) {
      guard = stepTapGuard(
        guard,
        { type: "pointerDown", pointerId: 1, isOnBar: false, place: { x, y: 0, key, isMouse } },
        at,
      ).state;
      const { press } = stepTapGuard(guard, { type: "click", detail, pointerId }, at + 60);
      if (press === "act") reached.push(key);
    }
    return reached;
  }

  it("never answers the key that took the first one's place", () => {
    const double = [
      [1000, 200, "End turn"],
      [1000 + DOUBLE_TAP_MS - 1, 210, "question End turn"],
    ] as const;
    expect(clicks(double)).toEqual(["End turn"]);
    expect(clicks(double, { pointerId: null })).toEqual(["End turn"]);
  });

  it("holds a thumb that keeps tapping until it pauses", () => {
    expect(
      clicks([
        [1000, 200, "Delete"],
        [1300, 200, "confirm Delete"],
        [1600, 200, "confirm Delete"],
        [1900, 200, "confirm Delete"],
        [1900 + DOUBLE_TAP_MS, 200, "confirm Delete"],
      ]),
    ).toEqual(["Delete", "confirm Delete"]);
  });

  it("leaves alone a key pressed twice, a press elsewhere and one after a pause", () => {
    const next = (at: number, x: number, key: string) =>
      clicks([
        [1000, 200, "Next"],
        [at, x, key],
      ]);
    expect(next(1150, 200, "Next")).toEqual(["Next", "Next"]);
    expect(next(1150, 200 + SAME_PLACE_PX + 1, "End turn")).toEqual(["Next", "End turn"]);
    expect(next(1000 + DOUBLE_TAP_MS, 200, "End turn")).toEqual(["Next", "End turn"]);
  });

  it("lets a quick mouse go from one key to the next, and holds its double click", () => {
    const mouse = (x: number) =>
      clicks(
        [
          [1000, 200, "Zoom in"],
          [1200, x, "Zoom out"],
        ],
        { isMouse: true },
      );
    expect(mouse(200 + SAME_PLACE_MOUSE_PX + 1)).toEqual(["Zoom in", "Zoom out"]);
    expect(mouse(201)).toEqual(["Zoom in"]);
  });

  it("never holds a click no pointer made", () => {
    const double = [
      [1000, 200, "Delete"],
      [1100, 200, "confirm Delete"],
    ] as const;
    expect(clicks(double, { detail: 0 })).toEqual(["Delete", "confirm Delete"]);
  });
});
