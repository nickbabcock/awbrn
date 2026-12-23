import { expect, it } from "vitest";
import { whiteKey } from "./white_key.ts";

it("offers what was chosen, then the units yet to act, then the bases", () => {
  const turn = {
    isPowerChosen: true,
    isAiming: true,
    isOver: false,
    idleUnits: 2,
    freeSites: 1,
  };
  expect(whiteKey(turn)).toBe("usePower");
  // Aiming lets the power go (`MatchActivePage`), and Fire takes its place.
  const aiming = { ...turn, isPowerChosen: false };
  expect(whiteKey(aiming)).toBe("fire");
  const moving = { ...aiming, isAiming: false };
  expect(whiteKey(moving)).toBe("nextUnit");
  expect(whiteKey({ ...moving, idleUnits: 0 })).toBe("nextBase");
  expect(whiteKey({ ...moving, idleUnits: 0, freeSites: 0 })).toBeNull();
});
