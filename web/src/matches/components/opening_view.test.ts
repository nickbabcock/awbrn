import { describe, expect, it } from "vitest";
import { opensView } from "./opening_view.ts";

describe("opensView", () => {
  // Only the board decides: the count of boards the page opened. The turn
  // ending is not covered here, since it loads no board at all.
  it.each([
    ["the first board", null, 1, true],
    ["a board the page loads afresh", { board: 1 }, 2, true],
    ["the board it opened already", { board: 1 }, 1, false],
  ])("opens the view once for each board: %s", (_, opened, board, opens) => {
    expect(opensView(opened, board)).toBe(opens);
  });
});
