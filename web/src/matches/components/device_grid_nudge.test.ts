import { describe, expect, it } from "vitest";
import { MoveBudget, nextNudge } from "./device_grid_nudge.ts";

describe("nextNudge", () => {
  it("moves a corner between device pixels onto the nearest one", () => {
    const next = nextNudge({ left: 43.328125, top: 182.90625 }, { x: 0, y: 0 }, 1.5)!;
    expect((43.328125 + next.x) * 1.5).toBeCloseTo(65, 9);
    expect((182.90625 + next.y) * 1.5).toBeCloseTo(274, 9);
  });

  it("keeps a move that lands on the grid, even from halfway between two pixels", () => {
    // 33 CSS pixels at 1.5 is 49.5 device pixels; the reads jitter either way.
    const made = { x: 1 / 3, y: 0 };
    for (const jitter of [-1.3e-6, 0, 1.3e-6]) {
      expect(nextNudge({ left: 33 + made.x + jitter, top: 120 }, made, 1.5)).toBeNull();
    }
  });

  it("settles within a sliver of a device pixel far down a long page", () => {
    // Single precision at 20000 CSS pixels is about a thousandth of a pixel.
    expect(nextNudge({ left: 20000.0009, top: 19999.9991 }, { x: 0, y: 0 }, 1.75)).toBeNull();
  });

  it("never moves the box more than half a device pixel from layout", () => {
    const next = nextNudge({ left: 10.6, top: 0 }, { x: 0.45, y: 0 }, 1)!;
    expect(Math.abs(next.x)).toBeLessThanOrEqual(0.5);
    expect(10.6 - 0.45 + next.x).toBeCloseTo(10, 9);
  });
});

describe("MoveBudget", () => {
  it("allows a few moves a frame and owes a refused one to the next", () => {
    const budget = new MoveBudget();
    expect(budget.take()).toBe(true);
    expect(budget.isFresh).toBe(true);
    for (let move = 1; move < 4; move += 1) expect(budget.take()).toBe(true);
    expect(budget.isFresh).toBe(false);
    expect(budget.take()).toBe(false);
    // The next frame reads the box again, and has its moves back.
    expect(budget.refill()).toBe(true);
    expect(budget.take()).toBe(true);
  });

  it("owes nothing when every move was made", () => {
    const budget = new MoveBudget();
    budget.take();
    expect(budget.refill()).toBe(false);
  });
});
