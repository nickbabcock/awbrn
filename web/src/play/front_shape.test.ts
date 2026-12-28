import { describe, expect, it } from "vitest";
import { fitHeadline, frontMapScale, frontShape } from "./front_shape.ts";

describe("frontShape", () => {
  it("leaves a row it does not hold empty, whatever the window's width", () => {
    expect(frontShape([0], "near", { tile: 10 })).toBe(
      "polygon(0px 0px, 0px 0px, 0px 10px, 0px 10px)",
    );
    expect(frontShape([0, 1], "near", { inset: 1, tile: 10 })).toBe(
      frontShape([0, 0], "near", { tile: 10 }),
    );
  });
});

describe("frontMapScale", () => {
  it("draws an ordinary map at 3x and fills the ground with a small or a low one", () => {
    expect(frontMapScale(21, 19)).toBe(3);
    expect(frontMapScale(10, 10)).toBe(6);
    expect(frontMapScale(40, 5)).toBe(7);
  });
});

describe("fitHeadline", () => {
  it("shrinks a long line to its room, but not past reading, and never grows a short one", () => {
    expect(fitHeadline("Ash", 600, 92)).toBe(92);
    const long = "A match with a very long name";
    expect(fitHeadline(long, 600, 92)).toBe(28);
    expect(fitHeadline(long, 200, 92)).toBe(16);
  });
});
