import { describe, expect, it } from "vitest";
import { useGameStore } from "./store.ts";

describe("a press of Whole map", () => {
  const asked = () => useGameStore.getState().wholeMapAsked;
  const { askWholeMap, setWholeMapAsked } = useGameStore.getState().actions;

  it("waits until the engine has taken it", () => {
    const letGo = askWholeMap();
    expect(asked()).toBe(true);
    letGo();
    expect(asked()).toBe(false);
  });

  it("is not let go by an older press that settles after Back and another press", () => {
    const first = askWholeMap();
    // Back.
    setWholeMapAsked(false);
    const second = askWholeMap();
    first();
    expect(asked()).toBe(true);
    second();
    expect(asked()).toBe(false);
  });

  it("is not let go by the last board's press settling late", () => {
    const last = askWholeMap();
    // Another match's board.
    useGameStore.getState().actions.reset();
    const next = askWholeMap();
    last();
    expect(asked()).toBe(true);
    next();
    expect(asked()).toBe(false);
  });
});

describe("a board opening", () => {
  const { beginBoard, markMoment, setBoardView, setCurrentDay } = useGameStore.getState().actions;
  const view = { type: "BoardView", scale: 2 } as unknown as Parameters<typeof setBoardView>[0];

  it("forgets what the last board said, and keeps the view only for the same match sent again", () => {
    for (const keepView of [true, false]) {
      setBoardView(view);
      setCurrentDay(4);
      markMoment({ type: "BoardMoment", kind: "power", day: 4, playerId: 1 } as never);
      const counted = useGameStore.getState().momentCount;
      beginBoard({ keepView });
      expect(useGameStore.getState()).toMatchObject({
        boardView: keepView ? view : null,
        currentDay: 1,
        moment: null,
        // The moments' count goes on across boards.
        momentCount: counted,
      });
    }
  });

  it("forgets the last board for one that failed, and the failure for the next", () => {
    const { failBoard } = useGameStore.getState().actions;
    setBoardView(view);
    setCurrentDay(4);
    failBoard("no map");
    expect(useGameStore.getState()).toMatchObject({
      boardFailure: "no map",
      boardView: null,
      currentDay: 1,
    });
    beginBoard({ keepView: false });
    expect(useGameStore.getState().boardFailure).toBeNull();
  });
});
