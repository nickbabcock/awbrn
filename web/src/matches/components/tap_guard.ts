/**
 * How long after the last pointer press on the review bar a press that
 * starts is taken for one more meant for the bar. Taps on Next or on "Back
 * to live" come every quarter to three quarters of a second; the last of
 * them lands live, and the next would land on the dock that took the bar's
 * place, End turn included.
 */
export const DOCK_SETTLE_MS = 1000;

/** How long a pointer's press is kept for the click it ends in: a later click acts. */
export const PRESS_KEPT_MS = 60_000;

/** What a pointer press on a dock key, or on the question it asks, does. */
export type DockPress = "act" | "ask" | "ignore";

/**
 * Whether a press that comes after a review is the viewer's, or one more
 * meant for the review bar. This is the one statement of the guard's rules.
 *
 * A return to live (the session's count of them changing) opens a window
 * that ends {@link DOCK_SETTLE_MS} after the last pointer press on the bar;
 * a dock laid out again with no new return opens none. A click on the dock
 * or on the question whose own pointer came down inside the window was
 * aimed at the bar, and holds the window open for as long again from that
 * press: a thumb that keeps tapping is never taken for a choice, and a press
 * after a real pause is. A press elsewhere holds nothing open.
 *
 * Held on the dock, End turn asks rather than ending, as it is the one move
 * that cannot be taken back; the other dock keys let the press go. On the
 * end-turn question, "End turn" lets a held press go and "Keep playing"
 * takes it, so a thumb alternating between them never ends the turn. A
 * click from the keyboard, a switch or a screen reader (no pointer behind
 * it), and one whose pointer's press is no longer kept, always acts. A click
 * that names no pointer is judged by the last press anywhere.
 */
export interface TapGuard {
  /** The session's count of returns the window was last opened for. */
  readonly armedFor: number;
  /** When a pointer last came down on the review bar. */
  readonly barPressedAt: number;
  /** When each pointer last came down, by its id, for {@link PRESS_KEPT_MS}. */
  readonly pressedAt: ReadonlyMap<number, number>;
  /** When a pointer last came down anywhere. */
  readonly lastPressedAt: number;
  /** When the window ends. */
  readonly until: number;
}

/** The guard of a page opened when the session had counted `returns`. */
export function tapGuard(returns: number): TapGuard {
  return {
    armedFor: returns,
    barPressedAt: -Infinity,
    pressedAt: new Map(),
    lastPressedAt: -Infinity,
    until: -Infinity,
  };
}

/** The key a click landed on: on the dock, or on the end-turn question. */
export type GuardedKey =
  | "dock"
  | "dockEndTurn"
  /** A dock key marked disabled, which refuses the press itself. */
  | "dockDisabled"
  | "keepPlaying"
  | "questionEndTurn";

export type TapGuardEvent =
  | { type: "pointerDown"; pointerId: number; isOnBar: boolean }
  /** The session's count of returns is `returns`. */
  | { type: "returned"; returns: number }
  /**
   * A click on `key`; `detail` is its count, 0 for one no pointer made.
   * `pointerId` is null where the browser does not say.
   */
  | { type: "press"; key: GuardedKey; detail: number; pointerId: number | null };

/** What a press the guard holds does, by the key it landed on. */
const HELD_PRESS: Record<Exclude<GuardedKey, "dockDisabled">, DockPress> = {
  dock: "ignore",
  dockEndTurn: "ask",
  keepPlaying: "act",
  questionEndTurn: "ignore",
};

/** The guard after `event` at `now`, and what a press does. */
export function stepTapGuard(
  state: TapGuard,
  event: TapGuardEvent,
  now: number,
): { state: TapGuard; press: DockPress } {
  switch (event.type) {
    case "pointerDown": {
      const pressedAt = new Map<number, number>();
      for (const [pointer, at] of state.pressedAt) {
        if (at > now - PRESS_KEPT_MS) pressedAt.set(pointer, at);
      }
      pressedAt.set(event.pointerId, now);
      return {
        state: {
          ...state,
          pressedAt,
          lastPressedAt: now,
          barPressedAt: event.isOnBar ? now : state.barPressedAt,
        },
        press: "act",
      };
    }
    case "returned":
      if (event.returns <= state.armedFor) return { state, press: "act" };
      return {
        state: {
          ...state,
          armedFor: event.returns,
          until: Math.max(state.until, state.barPressedAt + DOCK_SETTLE_MS),
        },
        press: "act",
      };
    case "press": {
      if (event.key === "dockDisabled" || event.detail <= 0) return { state, press: "act" };
      const pressedAt =
        event.pointerId === null ? state.lastPressedAt : state.pressedAt.get(event.pointerId);
      // A press no longer kept acts, though no press since has let it go.
      if (pressedAt === undefined || pressedAt <= now - PRESS_KEPT_MS || pressedAt >= state.until) {
        return { state, press: "act" };
      }
      return {
        state: { ...state, until: Math.max(state.until, pressedAt + DOCK_SETTLE_MS) },
        press: HELD_PRESS[event.key],
      };
    }
    default:
      return event satisfies never;
  }
}
