import { describe, expect, it } from "vitest";
import { isBoardPress } from "./page_board_keys.ts";

const press = (key: string, held: Partial<KeyboardEvent> = {}) => ({
  key,
  altKey: false,
  ctrlKey: false,
  metaKey: false,
  shiftKey: false,
  defaultPrevented: false,
  ...held,
});
const plain = { closest: () => null };
const field = { closest: () => ({}) as Element };

describe("isBoardPress", () => {
  it("plays every key of the board's while nothing has the focus", () => {
    for (const key of ["e", "Q", "ArrowUp", "Enter", " ", "w", "="]) {
      expect(isBoardPress(press(key), plain, true), key).toBe(true);
    }
    expect(isBoardPress(press("Enter", { ctrlKey: true }), plain, true)).toBe(true);
    // The page's own: Tab walks it, Ctrl+A selects it, P and ? are its keys.
    for (const own of [press("Tab"), press("a", { ctrlKey: true }), press("p"), press("?")]) {
      expect(isBoardPress(own, plain, true), own.key).toBe(false);
    }
  });

  it("leaves a focused key what presses it", () => {
    expect(isBoardPress(press("e"), plain, false)).toBe(true);
    expect(isBoardPress(press("Enter", { ctrlKey: true }), plain, false)).toBe(true);
    for (const key of ["Enter", " ", "ArrowDown"]) {
      expect(isBoardPress(press(key), plain, false), key).toBe(false);
    }
  });

  it("takes nothing from a field or a dialog, or a press already answered", () => {
    expect(isBoardPress(press("e"), field, false)).toBe(false);
    expect(isBoardPress(press("Enter", { ctrlKey: true }), field, false)).toBe(false);
    expect(isBoardPress(press("e", { defaultPrevented: true }), plain, true)).toBe(false);
  });
});
