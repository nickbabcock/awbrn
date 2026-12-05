import { describe, expect, it } from "vitest";
import { isStillAsking, isWholeMapShowing } from "./whole_map.ts";

const open = { wholeMap: true, wholeMapAsks: 3 };
const closed = { wholeMap: false, wholeMapAsks: 2 };

describe("isWholeMapShowing", () => {
  it("follows the engine once nothing is asked", () => {
    expect(isWholeMapShowing(open, null)).toBe(true);
    expect(isWholeMapShowing(closed, null)).toBe(false);
    expect(isWholeMapShowing(null, null)).toBe(false);
  });

  it("shows from the press, before the engine answers", () => {
    expect(isWholeMapShowing(closed, 2)).toBe(true);
  });
});

describe("isStillAsking", () => {
  it("waits until the engine has taken the ask", () => {
    expect(isStillAsking(2, closed)).toBe(true);
    expect(isStillAsking(2, open)).toBe(false);
  });

  it("stops waiting when the ask was taken and the whole map closed again", () => {
    // Whole map and a zoom in one engine frame: never open, but answered.
    expect(isStillAsking(2, { wholeMap: false, wholeMapAsks: 3 })).toBe(false);
  });

  it("stops waiting when the board goes", () => {
    expect(isStillAsking(2, null)).toBe(false);
  });

  it("never starts without a press", () => {
    expect(isStillAsking(null, closed)).toBe(false);
  });
});
