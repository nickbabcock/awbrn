import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { ArmyView } from "#/matches/components/Armies.tsx";
import { ArmySide, OtherArmies } from "#/matches/components/Flank.tsx";
import { pickFlanks } from "#/matches/components/flanks.ts";
import { Scoreline } from "#/matches/components/Scoreline.tsx";
import type { PlayerRosterEntry } from "#/wasm/awbrn_wasm.js";
import { buttons, textOf } from "../../../test/markup.ts";

const ignore = () => {};
const NAMES = ["Ada", "Bea", "Cal", "Dov", "Eli", "Fay"];
const FACTIONS = ["os", "bm", "ge", "yc", "bh", "rf"];

/** `count` armies, the first the viewer's and the second on the move; the last is out. */
function armies(count: number): ArmyView[] {
  return NAMES.slice(0, count).map((name, playerId) => ({
    army: {
      name,
      isActive: playerId === 1,
      entry: {
        playerId,
        coKey: "andy",
        actualFactionCode: FACTIONS[playerId]!,
        displayFactionCode: FACTIONS[playerId]!,
        eliminated: count > 2 && playerId === count - 1,
        stats: { funds: 1000 * (playerId + 1), unitCount: playerId, unitValue: 5000, income: 3000 },
      } as unknown as PlayerRosterEntry,
    } as ArmyView["army"],
    isViewer: playerId === 0,
    clock: {
      value: `${playerId + 1}:00`,
      isRunning: playerId === 1,
      pressure: "steady",
      label: `${playerId + 1} min left`,
      detail: "",
    },
  }));
}

describe.each([2, 6])("a match of %i armies", (count) => {
  const views = armies(count);
  const flanks = pickFlanks(views, 1);
  const names = NAMES.slice(0, count);

  it("gives every army one key to its sheet on a desktop, with its clock and funds or that it is out", () => {
    const html = renderToStaticMarkup(
      <>
        {(["near", "far"] as const).map((side) => (
          <ArmySide
            head={null}
            isTimed
            key={side}
            onOpen={ignore}
            say={null}
            side={side}
            view={flanks[side]}
            viewerTeam={null}
          >
            {side === "far" ? (
              <OtherArmies onOpen={ignore} viewerTeam={null} views={flanks.others} />
            ) : null}
          </ArmySide>
        ))}
      </>,
    );
    const keys = buttons(html).map((key) => key.name);
    expect(names.map((name) => keys.filter((key) => key.startsWith(name)).length)).toEqual(
      names.map(() => 1),
    );
    const text = textOf(html);
    for (const figure of ["1:00", "Funds: 1,000", "2:00", "Funds: 2,000"]) {
      expect(text).toContain(figure);
    }
    if (count > 2) expect(text).toContain("FayOut");
  });

  it("gives every army one key on a phone, the viewer first and the mover beside it", () => {
    const scoreline = (isOver: boolean) =>
      renderToStaticMarkup(
        <Scoreline
          flanks={flanks}
          isLit={({ army }) => army.isActive}
          isOver={isOver}
          onOpen={ignore}
        />,
      );
    const html = scoreline(false);
    const keys = buttons(html).map((key) => key.name.slice(0, 3));
    expect(keys.slice(0, 2)).toEqual(["Ada", "Bea"]);
    expect(keys.toSorted()).toEqual(names);
    expect(textOf(html)).toContain("on the move");
    expect(textOf(html)).toContain("1:00");
    if (count > 2) expect(textOf(html)).toContain("FayOut");
    expect(textOf(scoreline(true))).toContain("won");
    expect(textOf(scoreline(true))).not.toContain("on the move");
  });
});
