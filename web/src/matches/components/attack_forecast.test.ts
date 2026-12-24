import { describe, expect, it } from "vitest";
import {
  aimedAttack,
  dealFigure,
  engagementLabel,
  healthBoxes,
  isHeldAim,
  outcomeWords,
  replyWords,
  span,
  takeFigure,
} from "#/matches/components/attack_forecast.ts";
import type { AttackForecast, AttackPreview, Reply } from "#/wasm/awbrn_wasm.js";

function reply(overrides: Partial<Reply> = {}): Reply {
  return { damage: { low: 18, high: 22 }, first: false, attacker: "survives", ...overrides };
}

function forecast(overrides: Partial<AttackForecast> = {}): AttackForecast {
  return {
    target: { type: "unit", unit: "tank", name: "Tank", factionCode: "bm", health: 7 },
    damage: { low: 65, high: 75 },
    fate: "survives",
    reply: reply(),
    healthHidden: false,
    ...overrides,
  };
}

it("finds the target aimed at, and none before one is", () => {
  const targets = [0, 1].map((x) => ({ forecast: forecast(), target: { x, y: 0 } }));
  const preview = { targets } as unknown as AttackPreview;
  expect(aimedAttack({ ...preview, aimed: 1 })).toBe(targets[1]);
  expect(aimedAttack(preview)).toBeNull();
});

describe("span", () => {
  it("reads a spread as a range, and a bracket of one value as one figure", () => {
    expect(span({ low: 65, high: 75 })).toBe("65–75");
    expect(span({ low: 100, high: 100 })).toBe("100");
  });
});

describe("engagementLabel", () => {
  // An order is an action: its target is named as an action line names
  // another's unit, by its player, and never by the army the board shows.
  it("names the target by its player, as the key's face does", () => {
    const ownerOf = (code: string) => (code === "bm" ? "Misty" : null);
    expect(engagementLabel("Fire", forecast(), undefined, ownerOf)).toBe(
      "Fire Misty's Tank at 7 HP, dealing 65–75%, taking 18–22% back",
    );
    // Where no player is known, the target is the enemy's.
    expect(engagementLabel("Fire", forecast(), undefined, () => null)).toBe(
      "Fire enemy Tank at 7 HP, dealing 65–75%, taking 18–22% back",
    );
  });

  // A planner's board has armies and no players: as the board does.
  it("names the target by its army where the board has no players", () => {
    expect(engagementLabel("Fire", forecast())).toBe(
      "Fire Blue Moon Tank at 7 HP, dealing 65–75%, taking 18–22% back",
    );
  });

  it("says the target's tile, when it is given", () => {
    expect(engagementLabel("Fire", forecast(), { x: 10, y: 11 })).toBe(
      "Fire Blue Moon Tank on 11, 12 at 7 HP, dealing 65–75%, taking 18–22% back",
    );
  });

  // No reply and a reply that happens to do nothing are different facts.
  it("says no reply rather than a counter of zero", () => {
    expect(engagementLabel("Fire", forecast({ reply: undefined }))).toBe(
      "Fire Blue Moon Tank at 7 HP, dealing 65–75%, with no reply",
    );
  });

  // The figure is uncapped, the way AWBW reports it, so an overkill is visible
  // as one rather than collapsing onto 100%.
  it("distinguishes a certain kill from a possible one", () => {
    expect(
      engagementLabel(
        "Fire",
        forecast({ damage: { low: 104, high: 116 }, reply: undefined, fate: "falls" }),
      ),
    ).toBe("Fire Blue Moon Tank at 7 HP, dealing 104–116%, destroying it");
    expect(engagementLabel("Fire", forecast({ fate: "mayFall" }))).toBe(
      "Fire Blue Moon Tank at 7 HP, dealing 65–75%, possibly destroying it, taking 18–22% back",
    );
  });

  // A commander who answers first inverts the exchange, and a reader who cannot
  // see the label has no other way to learn that.
  it("says a pre-emptive counter comes first", () => {
    expect(engagementLabel("Fire", forecast({ reply: reply({ first: true }) }))).toBe(
      "Fire Blue Moon Tank at 7 HP, dealing 65–75%, taking 18–22% first",
    );
  });

  it("says a reply that finishes the unit, and one that may", () => {
    expect(engagementLabel("Fire", forecast({ reply: reply({ attacker: "falls" }) }))).toContain(
      "taking 18–22% back, losing your unit",
    );
    expect(engagementLabel("Fire", forecast({ reply: reply({ attacker: "mayFall" }) }))).toContain(
      "taking 18–22% back, possibly losing your unit",
    );
  });

  // Over every health a hidden unit may have, the brackets are too wide to
  // choose by. The strike's floor and the reply's ceiling still are not.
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
          reply: reply({ damage: { low: 5, high: 7 } }),
          healthHidden: true,
        }),
      ),
    ).toBe(
      "Fire Brown Desert Infantry, health hidden, dealing at least 52%, taking at most 7% back",
    );
  });

  // A bound past the whole unit says no more than the whole unit.
  it("holds a bound against hidden health to the whole unit", () => {
    expect(
      engagementLabel(
        "Fire",
        forecast({
          damage: { low: 160, high: 175 },
          reply: reply({ damage: { low: 110, high: 122 } }),
          healthHidden: true,
        }),
      ),
    ).toBe("Fire Blue Moon Tank, health hidden, dealing at least 100%, taking at most 100% back");
  });

  it("claims only a certain kill against hidden health", () => {
    expect(
      engagementLabel(
        "Fire",
        forecast({
          damage: { low: 104, high: 175 },
          reply: undefined,
          fate: "falls",
          healthHidden: true,
        }),
      ),
    ).toBe("Fire Blue Moon Tank, health hidden, dealing at least 100%, destroying it");
    expect(engagementLabel("Fire", forecast({ fate: "mayFall", healthHidden: true }))).toBe(
      "Fire Blue Moon Tank, health hidden, dealing at least 65%, taking at most 22% back",
    );
  });

  it("names a destructible tile without an army", () => {
    expect(
      engagementLabel(
        "Fire",
        forecast({ target: { type: "tile", name: "Pipe Seam" }, reply: undefined }),
      ),
    ).toBe("Fire Pipe Seam, dealing 65–75%, with no reply");
  });
});

describe("a target's few words", () => {
  const hidden = { healthHidden: true, damage: { low: 52, high: 610 } };

  it("bounds both figures against hidden health, and never past the whole unit", () => {
    expect(dealFigure(forecast())).toBe("65–75");
    expect(takeFigure(forecast({ reply: reply({ damage: { low: 6, high: 6 } }) }))).toBe("6");
    expect(dealFigure(forecast(hidden))).toBe("52+");
    expect(
      takeFigure(forecast({ ...hidden, reply: reply({ damage: { low: 0, high: 140 } }) })),
    ).toBe("up to 100");
    expect(takeFigure(forecast({ reply: undefined }))).toBeNull();
  });

  it("says a roll destroys only where the engine says it always does", () => {
    expect(outcomeWords(forecast())).toBeNull();
    expect(outcomeWords(forecast({ fate: "mayFall" }))).toBe("Might be destroyed");
    expect(outcomeWords(forecast({ fate: "falls" }))).toBe("Destroyed");
    // A roll that might finish hidden health says nothing of it.
    expect(outcomeWords(forecast({ ...hidden, fate: "mayFall" }))).toBeNull();
  });

  it("says a reply that finishes the unit, and one that might", () => {
    expect(replyWords(forecast(), "Recon")).toBeNull();
    expect(replyWords(forecast({ reply: reply({ attacker: "mayFall" }) }), "Recon")).toBe(
      "Your Recon might be destroyed",
    );
    expect(replyWords(forecast({ reply: reply({ attacker: "falls" }) }), "Recon")).toBe(
      "Your Recon is destroyed",
    );
  });

  it("tells the HP sure to be left from the HP that might be", () => {
    expect(healthBoxes(forecast({ healthLeft: { low: 2, high: 4 } }))?.join(" ")).toBe(
      "left left might might gone gone gone gone gone gone",
    );
    expect(healthBoxes(forecast())).toBeNull();
    expect(healthBoxes(forecast({ fate: "falls", healthLeft: { low: 0, high: 0 } }))).toBeNull();
  });
});

describe("isHeldAim", () => {
  const target = { x: 3, y: 4 };
  const aim = { forecast: forecast(), target };
  const fire = {
    name: "Fire",
    action: { type: "move", action: { type: "attack", target } },
  } as const;
  const wait = { name: "Wait", action: { type: "move", action: { type: "wait" } } } as const;

  it("tells a target held by a press from orders to choose among", () => {
    expect(isHeldAim([fire], aim)).toBe(true);
    expect(isHeldAim([fire, wait], aim)).toBe(false);
    expect(isHeldAim([wait], aim)).toBe(false);
    expect(isHeldAim([fire], null)).toBe(false);
  });
});
