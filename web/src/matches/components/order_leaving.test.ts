import { describe, expect, it } from "vitest";
import { leavingState, settleLeaving, type Leaving } from "./order_leaving.ts";

describe("orders put away with a key", () => {
  const orders = ["Fire", "Wait"];
  const others = ["Wait"];
  const left: Leaving<string[]> = { orders, isKept: false };

  it("shows orders nobody put away, and others the engine offers", () => {
    expect(leavingState(null, orders)).toBe("shown");
    expect(leavingState(left, others)).toBe("shown");
  });

  it("keeps orders put away until the engine answers, however long it takes", () => {
    expect(leavingState(left, orders)).toBe("hidden");
    // Nothing but the engine's answer changes it: there is no clock.
    expect(settleLeaving(left, orders, false)).toBe(left);
    expect(leavingState(settleLeaving(left, orders, false), orders)).toBe("hidden");
  });

  it("brings orders back when the engine kept them", () => {
    const kept = settleLeaving(left, orders, true);
    expect(kept).toEqual({ orders, isKept: true });
    expect(leavingState(kept, orders)).toBe("back");
  });

  it("hears an answer only about the orders it was given on", () => {
    // The engine replaced the orders before the answer came: the answer is
    // about the old ones, which are gone.
    expect(settleLeaving(left, others, true)).toBe(left);
    expect(settleLeaving(null, orders, true)).toBeNull();
    expect(leavingState(settleLeaving(left, others, true), others)).toBe("shown");
  });

  it("puts orders that came back away again with the next key", () => {
    const kept = settleLeaving(left, orders, true);
    const again: Leaving<string[]> = { orders, isKept: false };
    expect(leavingState(again, orders)).toBe("hidden");
    // A late answer to the first key does not undo the second.
    expect(settleLeaving(kept, orders, false)).toBe(kept);
  });
});
