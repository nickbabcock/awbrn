import { describe, expect, it } from "vitest";
import { opensView } from "./opening_view.ts";

describe("opensView", () => {
  it.each([
    ["the first board", null, 1, 3, 2, true],
    ["a board the page loads afresh", { board: 1, scale: 3 }, 2, 3, 3, true],
    ["the board it opened already", { board: 1, scale: 3 }, 1, 3, 3, false],
    ["a window made larger", { board: 1, scale: 2 }, 1, 3, 2, true],
    ["a window made larger under the viewer's own zoom", { board: 1, scale: 2 }, 1, 3, 4, false],
    ["a window made smaller under a smaller zoom", { board: 1, scale: 3 }, 1, 2, 2.5, false],
    ["a window made larger under the whole map", { board: 1, scale: 2 }, 1, 3, null, false],
  ])("%s", (_, opened, board, scale, shown, opens) => {
    expect(opensView(opened, board, scale, shown)).toBe(opens);
  });
});
