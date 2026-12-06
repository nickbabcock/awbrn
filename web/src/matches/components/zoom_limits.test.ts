import { describe, expect, it } from "vitest";
import { canZoomWay } from "./zoom_limits.ts";

const view = (scale: number, fitScale = 0.8) => ({ scale, fitScale, maxScale: 4 });

describe("which way the board can still zoom", () => {
  it("goes nowhere past a limit, or for a wheel that does not turn", () => {
    expect(canZoomWay(view(4), 1)).toBe(false);
    expect(canZoomWay(view(4), -1)).toBe(true);
    expect(canZoomWay(view(0.8), -1)).toBe(false);
    expect(canZoomWay(view(0.8), 1)).toBe(true);
    expect(canZoomWay(view(2), 0)).toBe(false);
    expect(canZoomWay(null, -1)).toBe(true);
  });
});
