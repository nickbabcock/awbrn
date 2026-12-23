import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { BuildMenu } from "#/matches/components/BuildMenu.tsx";
import { attr, buttons } from "../../../test/markup.ts";

const ignore = () => {};

/** The units a menu that opened on 7,000 funds lets the player order now. */
function orderable(funds: number | null): string[] {
  const html = renderToStaticMarkup(
    <BuildMenu
      anchor={null}
      factionCode="os"
      funds={funds}
      isEnabled
      onBuild={ignore}
      onDismiss={ignore}
      onRestoreFocus={ignore}
      options={[
        { unit: "infantry", name: "Infantry", cost: 1000, affordable: true, labLocked: false },
        { unit: "tank", name: "Tank", cost: 7000, affordable: true, labLocked: false },
        { unit: "md-tank", name: "Md. Tank", cost: 16000, affordable: false, labLocked: false },
      ]}
      presentation="board"
      site={{ x: 1, y: 2, facility: "base" }}
    />,
  );
  return buttons(html)
    .filter(({ tag }) => attr(tag, "disabled") === null)
    .map(({ text }) => /^\D+?(?=costs)/.exec(text)?.[0] ?? text);
}

it("offers what the funds now reach, not what they reached as the menu opened", () => {
  expect(orderable(6999)).toEqual(["Infantry"]);
  expect(orderable(16000)).toEqual(["Infantry", "Tank", "Md. Tank"]);
  expect(orderable(null)).toEqual(["Infantry", "Tank"]);
});
