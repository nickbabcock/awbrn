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
/** An element inside what `selector` finds, or inside nothing the board minds. */
const within = (selector?: string) => ({
  closest: (list: string) =>
    list.split(", ").some((each) => each === selector) ? ({} as Element) : null,
});
const plain = within();

describe("isBoardPress", () => {
  it("plays every key of the board's while nothing has the focus", () => {
    for (const key of ["e", "Q", "ArrowUp", "Enter", " ", "w", "="]) {
      expect(isBoardPress(press(key), plain, true), key).toBe(true);
    }
    for (const held of [{ ctrlKey: true }, { metaKey: true }]) {
      expect(isBoardPress(press("Enter", held), plain, true)).toBe(true);
    }
    // The page's own: Tab walks it, Ctrl+A selects it, P and ? are its keys.
    for (const own of [
      press("Tab"),
      press("a", { ctrlKey: true }),
      press("e", { altKey: true }),
      press("p"),
      press("?"),
    ]) {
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

  it.each([
    "input",
    "textarea",
    "select",
    "dialog",
    '[role="dialog"]',
    '[role="alertdialog"]',
    '[role="menu"]',
    '[role="listbox"]',
  ])("takes nothing from inside %s", (selector) => {
    expect(isBoardPress(press("e"), within(selector), false)).toBe(false);
    expect(isBoardPress(press("Enter", { ctrlKey: true }), within(selector), false)).toBe(false);
  });

  it("takes no press already answered", () => {
    expect(isBoardPress(press("e", { defaultPrevented: true }), plain, true)).toBe(false);
  });
});
