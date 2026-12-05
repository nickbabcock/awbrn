import { describe, expect, it } from "vitest";
import {
  counterLoss,
  engagementLabel,
  formatBracket,
  shownBound,
} from "#/matches/components/attack_forecast.ts";
import type { AttackForecast } from "#/wasm/awbrn_wasm.js";

function forecast(overrides: Partial<AttackForecast> = {}): AttackForecast {
  return {
    target: { type: "unit", unit: "tank", name: "Tank", factionCode: "bm", health: 7 },
    damage: { low: 65, high: 75 },
    counter: { low: 18, high: 22 },
    counterFirst: false,
    destroys: false,
    mayDestroy: false,
    counterDestroys: false,
    counterMayDestroy: false,
    assumesFullHealth: false,
    ...overrides,
  };
}

describe("formatBracket", () => {
  it("reads a spread as a range", () => {
    expect(formatBracket({ low: 65, high: 75 })).toBe("65 – 75%");
  });

  // A commander with no luck rules produces a bracket of one value, which is a
  // common case rather than an edge one, and writing it as a range is noise.
  it("collapses a bracket of one value to one number", () => {
    expect(formatBracket({ low: 100, high: 100 })).toBe("100%");
  });
});

describe("engagementLabel", () => {
  // An order is an action: its target is named as an action line names
  // another's unit, by its player, and never by the army the board shows.
  it("names the target by its player, as the key's face does", () => {
    const ownerOf = (code: string) => (code === "bm" ? "Misty" : null);
    expect(engagementLabel("Fire", forecast(), undefined, ownerOf)).toBe(
      "Fire Misty's Tank at 7 HP, dealing 65 – 75%, taking 18 – 22% back",
    );
    // Where no player is known, the target is the enemy's.
    expect(engagementLabel("Fire", forecast(), undefined, () => null)).toBe(
      "Fire enemy Tank at 7 HP, dealing 65 – 75%, taking 18 – 22% back",
    );
  });

  // A planner's board has armies and no players: as the board does.
  it("names the target by its army where the board has no players", () => {
    expect(engagementLabel("Fire", forecast())).toBe(
      "Fire Blue Moon Tank at 7 HP, dealing 65 – 75%, taking 18 – 22% back",
    );
  });

  it("says the target's tile, when it is given", () => {
    expect(engagementLabel("Fire", forecast(), { x: 10, y: 11 })).toBe(
      "Fire Blue Moon Tank on 11, 12 at 7 HP, dealing 65 – 75%, taking 18 – 22% back",
    );
  });

  // No reply and a reply that happens to do nothing are different facts.
  it("says no reply rather than a counter of zero", () => {
    expect(engagementLabel("Fire", forecast({ counter: undefined }))).toBe(
      "Fire Blue Moon Tank at 7 HP, dealing 65 – 75%, with no reply",
    );
  });

  // The figure is uncapped, the way AWBW reports it, so an overkill is visible
  // as one rather than collapsing onto 100%.
  it("distinguishes a certain kill from a possible one", () => {
    expect(
      engagementLabel(
        "Fire",
        forecast({ damage: { low: 104, high: 116 }, counter: undefined, destroys: true }),
      ),
    ).toBe("Fire Blue Moon Tank at 7 HP, dealing 104 – 116%, destroying it");
    expect(engagementLabel("Fire", forecast({ mayDestroy: true }))).toBe(
      "Fire Blue Moon Tank at 7 HP, dealing 65 – 75%, possibly destroying it, taking 18 – 22% back",
    );
  });

  // A commander who answers first inverts the exchange, and a reader who cannot
  // see the label has no other way to learn that.
  it("says a pre-emptive counter comes first", () => {
    expect(engagementLabel("Fire", forecast({ counterFirst: true }))).toBe(
      "Fire Blue Moon Tank at 7 HP, dealing 65 – 75%, taking 18 – 22% first",
    );
  });

  // Read at full health, the strike's floor and the reply's ceiling hold
  // whatever the hidden health is; nothing else in the brackets does.
  it("states bounds against hidden health", () => {
    expect(
      engagementLabel(
        "Fire",
        forecast({
          target: {
            type: "unit",
            unit: "infantry",
            name: "Infantry",
            factionCode: "bd",
            health: undefined,
          },
          damage: { low: 52, high: 61 },
          counter: { low: 5, high: 7 },
          assumesFullHealth: true,
        }),
      ),
    ).toBe(
      "Fire Brown Desert Infantry, health hidden, dealing at least 52%, taking at most 7% back",
    );
  });

  // A bound past the whole unit says no more than the whole unit.
  it("holds a bound against hidden health to the whole unit", () => {
    expect(shownBound(122)).toBe(100);
    expect(shownBound(73)).toBe(73);
    expect(
      engagementLabel(
        "Fire",
        forecast({
          damage: { low: 160, high: 175 },
          counter: { low: 110, high: 122 },
          assumesFullHealth: true,
        }),
      ),
    ).toBe("Fire Blue Moon Tank, health hidden, dealing at least 100%, taking at most 100% back");
  });

  it("claims no kill against hidden health", () => {
    expect(
      engagementLabel(
        "Fire",
        forecast({ counter: undefined, destroys: true, assumesFullHealth: true }),
      ),
    ).toBe("Fire Blue Moon Tank, health hidden, dealing at least 65%, with no reply");
    expect(engagementLabel("Fire", forecast({ mayDestroy: true, assumesFullHealth: true }))).toBe(
      "Fire Blue Moon Tank, health hidden, dealing at least 65%, taking at most 22% back",
    );
  });

  it("names a destructible tile without an army", () => {
    expect(
      engagementLabel(
        "Fire",
        forecast({ target: { type: "tile", name: "Pipe Seam" }, counter: undefined }),
      ),
    ).toBe("Fire Pipe Seam, dealing 65 – 75%, with no reply");
  });
});

describe("counterLoss", () => {
  it("flags a reply that finishes the unit even at its weakest", () => {
    expect(counterLoss(forecast({ counterDestroys: true }))).toBe("lost");
    expect(engagementLabel("Fire", forecast({ counterDestroys: true }))).toBe(
      "Fire Blue Moon Tank at 7 HP, dealing 65 – 75%, taking 18 – 22% back, losing your unit",
    );
  });

  it("flags a reply that may finish it", () => {
    expect(counterLoss(forecast({ counterMayDestroy: true }))).toBe("risk");
    expect(engagementLabel("Fire", forecast({ counterMayDestroy: true }))).toBe(
      "Fire Blue Moon Tank at 7 HP, dealing 65 – 75%, taking 18 – 22% back, possibly losing your unit",
    );
  });

  // Against hidden health the reply is the most it could be.
  it("reads a loss against hidden health as only a risk", () => {
    expect(counterLoss(forecast({ counterDestroys: true, assumesFullHealth: true }))).toBe("risk");
  });

  it("says nothing of a reply the unit survives", () => {
    expect(counterLoss(forecast())).toBeNull();
  });
});
