import { describe, expect, it } from "vitest";
import { opensView } from "./opening_view.ts";

describe("opensView", () => {
  it("opens the first board", () => {
    expect(opensView(null, 1)).toBe(true);
  });

  it("opens a board the page loads afresh", () => {
    expect(opensView({ board: 1 }, 2)).toBe(true);
  });

  it("leaves the same board's view alone, as when the viewer's turn ends", () => {
    // A turn ending loads no board: the count of boards the page opened
    // stays as it was, and so does the view, zoom and whole map included.
    expect(opensView({ board: 1 }, 1)).toBe(false);
  });
});
