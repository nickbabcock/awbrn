import { describe, expect, it } from "vitest";
import type { PressTarget } from "#/canvas_courier/page_board_keys.ts";
import { clickReturnsKeys, isBoardKey } from "./replay_keys.ts";

/** An element inside, or itself, whatever one of `selectors` finds. */
function within(...selectors: string[]): PressTarget {
  return {
    closest: (query: string) =>
      query.split(", ").some((each) => selectors.includes(each)) ? ({} as Element) : null,
  };
}

const key = within();
const slider = within("input[type=range]");
const menuKey = within("[aria-haspopup]");
const openMenuKey = within("[aria-haspopup]", '[aria-haspopup][aria-expanded="true"]');
const sheet = within('[role="dialog"]');
const list = within('[role="listbox"]');

const press = (name: string, more = {}) => ({
  key: name,
  altKey: false,
  ctrlKey: false,
  metaKey: false,
  shiftKey: false,
  defaultPrevented: false,
  ...more,
});

describe("clickReturnsKeys", () => {
  it("gives the board the keys back after a click on a key or the scrubber", () => {
    expect(clickReturnsKeys(1, key)).toBe(true);
    expect(clickReturnsKeys(2, key)).toBe(true);
    expect(clickReturnsKeys(1, slider)).toBe(true);
  });

  it("leaves the focus on a key that Space or Enter pressed", () => {
    expect(clickReturnsKeys(0, key)).toBe(false);
  });

  it("leaves the focus to menus, lists and sheets", () => {
    for (const target of [menuKey, openMenuKey, list, sheet]) {
      expect(clickReturnsKeys(1, target)).toBe(false);
    }
  });
});

describe("isBoardKey", () => {
  it("steps the archive with the arrows from any key the focus is on", () => {
    for (const name of ["ArrowLeft", "ArrowRight"]) {
      expect(isBoardKey(press(name), key, false)).toBe(true);
      expect(isBoardKey(press(name), menuKey, false)).toBe(true);
    }
    expect(isBoardKey(press("ArrowDown"), key, false)).toBe(false);
  });

  it("leaves the arrows to what uses them", () => {
    for (const target of [slider, openMenuKey, list, sheet]) {
      expect(isBoardKey(press("ArrowRight"), target, false)).toBe(false);
    }
    expect(isBoardKey(press("ArrowRight", { defaultPrevented: true }), key, false)).toBe(false);
    expect(isBoardKey(press("ArrowLeft", { altKey: true }), key, false)).toBe(false);
  });

  it("leaves Space to the key the focus is on", () => {
    expect(isBoardKey(press(" "), key, false)).toBe(false);
    expect(isBoardKey(press(" "), key, true)).toBe(true);
  });
});
