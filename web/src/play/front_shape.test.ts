import { describe, expect, it } from "vitest";
import { fitHeadline, frontMapScale, frontShape } from "./front_shape.ts";

describe("frontShape", () => {
  it("steps in from the army's own edge, a tile at a time", () => {
    expect(frontShape([2, 1], "near", { tile: 10 })).toBe(
      "polygon(0px 0px, calc(var(--spare, 0px) + 20px) 0px, calc(var(--spare, 0px) + 20px) 10px, calc(var(--spare, 0px) + 10px) 10px, calc(var(--spare, 0px) + 10px) 20px, 0px 20px)",
    );
    expect(frontShape([1], "far", { tile: 10 })).toBe(
      "polygon(100% 0px, calc(100% - calc(var(--spare, 0px) + 10px)) 0px, calc(100% - calc(var(--spare, 0px) + 10px)) 10px, 100% 10px)",
    );
  });

  it("leaves a row it does not hold empty, whatever the window's width", () => {
    expect(frontShape([0], "near", { tile: 10 })).toBe(
      "polygon(0px 0px, 0px 0px, 0px 10px, 0px 10px)",
    );
    expect(frontShape([1], "near", { inset: 1, tile: 10 })).toBe(
      frontShape([0], "near", { tile: 10 }),
    );
  });
});

describe("frontMapScale", () => {
  it("draws an ordinary map at 3x and fills the ground with a small one", () => {
    expect(frontMapScale(21, 19)).toBe(3);
    expect(frontMapScale(10, 10)).toBe(6);
  });
});

describe("fitHeadline", () => {
  it("shrinks a long line to its room and never grows a short one", () => {
    expect(fitHeadline("Ash", 600, 92)).toBe(92);
    const long = "A match with a very long name";
    expect(fitHeadline(long, 600, 92) * 0.72 * long.length).toBeLessThanOrEqual(600);
  });
});
