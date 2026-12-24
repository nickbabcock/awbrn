import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { uiAtlasSpriteStyle } from "#/components/game_sprites.ts";
import { PhoneTargets } from "#/matches/components/AttackForecast.tsx";
import { END_TURN_KEY } from "#/matches/components/dock_settle.ts";
import { EndTurnDialog, EndTurnKey } from "#/matches/components/EndTurn.tsx";
import { KeysHelp, openKeysHelp } from "#/matches/components/KeysHelp.tsx";
import { TurnLog } from "#/matches/components/TurnLog.tsx";
import { tapGuard } from "#/matches/components/tap_guard.ts";
import type { LogLine } from "#/matches/log_line.ts";
import type { MatchArmy } from "#/matches/match_armies.ts";
import type { AttackAim, PlayerRosterEntry } from "#/wasm/awbrn_wasm.js";
import { attr, button, buttons, textOf } from "../../../test/markup.ts";

const ignore = () => {};

const { compactTouch } = vi.hoisted(() => ({ compactTouch: vi.fn(() => false) }));
vi.mock("#/ui/useCompactTouch.ts", () => ({ useCompactTouch: compactTouch }));

/** The end-turn question, open, on a phone or a desktop. */
function question(isPhone: boolean): string {
  compactTouch.mockReturnValue(isPhone);
  return renderToStaticMarkup(
    <EndTurnDialog
      guard={{ current: tapGuard(0) }}
      isEnding={false}
      isOpen
      onConfirm={ignore}
      onOpenChange={ignore}
      residue="2 units and your CO power unused"
    />,
  );
}

describe("the end-turn question the dock asks", () => {
  it("says what is left", () => {
    expect(textOf(question(false))).toContain("2 units and your CO power unused");
  });

  it("opens on Keep playing, first for the keyboard, on a phone too", () => {
    const phone = question(true);
    expect(buttons(phone).map((key) => key.name)).toEqual(["Keep playing", "End turn"]);
    expect(attr(button(phone, "Keep playing").tag, "data-autofocus")).toBe("true");
  });
});

describe("the dock's End turn", () => {
  function endTurnKey(isDisabled: boolean) {
    const html = renderToStaticMarkup(
      <EndTurnKey
        factionCode="os"
        isDisabled={isDisabled}
        isLoading={false}
        isSpent
        onPress={ignore}
        size="dock"
      />,
    );
    return button(html, "End turn").tag;
  }

  it("is known to the guard, and marked when disabled, which refuses a press itself", () => {
    expect(attr(endTurnKey(false), END_TURN_KEY)).toBe("");
    expect(attr(endTurnKey(false), "aria-disabled")).toBeNull();
    expect(attr(endTurnKey(true), "aria-disabled")).toBe("true");
  });
});

describe("a log line picked while a step is answered", () => {
  it("is marked rather than disabled, so it keeps the focus", () => {
    const boundaries = [
      { day: 1, actingSlot: null },
      { day: 1, actingSlot: 0 },
      { day: 1, actingSlot: 0 },
    ];
    const props = {
      armies: [],
      boundaries,
      currentIndex: 2,
      onSeek: ignore,
      viewer: "watcher",
    } as const;
    const waiting = buttons(renderToStaticMarkup(<TurnLog {...props} isDisabled />));
    expect(waiting.length).toBeGreaterThan(0);
    for (const row of waiting) {
      expect(attr(row.tag, "aria-disabled")).toBe("true");
      expect(attr(row.tag, "disabled")).toBeNull();
    }
    for (const row of buttons(renderToStaticMarkup(<TurnLog {...props} />))) {
      expect(attr(row.tag, "aria-disabled")).toBeNull();
    }
  });
});

describe("a run of like actions in the log", () => {
  const army = (playerId: number) =>
    ({
      name: `P${playerId}`,
      userId: `u${playerId}`,
      entry: { playerId, displayFactionCode: "os", displayFactionName: "Orange Star" },
    }) as MatchArmy;
  const tile = { x: 1, y: 1 };
  const hit: LogLine = {
    kind: "attacked",
    unit: "tank",
    result: "damaged",
    target: { isOwn: false, unit: "tank", owner: "1" },
    tile,
  };
  const taking: LogLine = {
    kind: "captured",
    stage: "began",
    unit: "infantry",
    property: "city",
    tile,
  };
  const boundaries = [null, hit, hit, taking, taking].map((summary, index) => ({
    day: 1,
    actingSlot: index === 0 ? null : 0,
    summary,
  }));

  it.each([
    [2, "Hit Tank 2/2"],
    // Among more, whose Tank it was is said.
    [3, "Hit P1's Tank 2/2"],
  ])("is one row that counts them, between %i armies", (count, hits) => {
    const html = renderToStaticMarkup(
      <TurnLog
        armies={Array.from({ length: count }, (_, playerId) => army(playerId))}
        boundaries={boundaries}
        currentIndex={2}
        onSeek={ignore}
        viewer="watcher"
      />,
    );
    expect(buttons(html).map((row) => row.text)).toEqual([hits, "Capturing ×2"]);
  });
});

describe("the targets in reach on a phone", () => {
  it("draws the health the player is shown, and words the bounds and the power it might fill", () => {
    const aim = (health: number | undefined, x: number): AttackAim => ({
      target: { x, y: 0 },
      forecast: {
        target: { type: "unit", unit: "tank", name: "Tank", factionCode: "bm", health },
        damage: { low: 52, high: 140 },
        fate: "mayFall",
        reply: { damage: { low: 0, high: 130 }, first: false, attacker: "survives" },
        healthHidden: health === undefined,
      },
      charge: { attacker: { low: 5000, high: 8000 }, target: { low: 0, high: 0 } },
    });
    // 7,000 of charge short of the first power.
    const entry = {
      coKey: "sami",
      powerCharge: 20_000,
      powerStarCharge: 9000,
      copCost: 27_000,
      scopCost: 72_000,
    } as PlayerRosterEntry;
    const html = renderToStaticMarkup(
      <PhoneTargets
        entry={entry}
        onAim={ignore}
        onCover={undefined}
        preview={{
          attacker: { unit: "tank", name: "Tank", factionCode: "os", health: 10 },
          targets: [aim(3, 0), aim(undefined, 1)],
          aimed: 1,
          units: [],
          route: [],
        }}
      />,
    );
    const cards = html.split("<li").slice(1);
    const digits = ["3", "Question"].map(
      (name) => uiAtlasSpriteStyle(`Healthv2/${name}.png`, 2)!.backgroundPosition as string,
    );
    expect(cards.map((card) => digits.map((digit) => card.includes(digit)))).toEqual([
      [true, false],
      [false, true],
    ]);
    expect(buttons(html)[1]!.text).toBe("52+%Take up to 100");
    expect(textOf(html)).toContain("Might fill Double Time");
  });
});

describe("keys help in a review", () => {
  it("writes the way back as Esc or End, in one casing", () => {
    openKeysHelp();
    const html = renderToStaticMarkup(<KeysHelp board="review" />);
    const line = /<li\b[^>]*>(?:(?!<\/li>)[\s\S])*Back to live(?:(?!<\/li>)[\s\S])*<\/li>/.exec(
      html,
    );
    expect(line).not.toBeNull();
    const words = textOf(line![0]);
    expect(words).toContain("Escor");
    expect(words).toContain("End");
    expect(words).not.toContain("END");
  });
});
