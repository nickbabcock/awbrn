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
