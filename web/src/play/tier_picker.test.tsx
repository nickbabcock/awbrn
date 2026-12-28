import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { coRoster } from "#/co_roster.ts";
import { TierPicker } from "#/play/TierPicker.tsx";
import { attr, buttons } from "../../test/markup.ts";

const ignore = () => {};
const [andy, banned] = [1, coRoster.find((co) => co.key === "sturm")!.awbwId];

function faces(markup: string) {
  return buttons(markup)
    .map(({ tag }) => ({
      describedBy: attr(tag, "aria-describedby")?.split(" "),
      isDisabled: attr(tag, "disabled") !== null,
      isLocked: attr(tag, "aria-disabled") === "true",
      label: attr(tag, "aria-label"),
    }))
    .filter((face) => face.describedBy !== undefined);
}

describe("the commander picker", () => {
  const pick = renderToStaticMarkup(
    <TierPicker
      bannedCoIds={new Set([banned])}
      chosenCoId={andy}
      factionCode="os"
      mode="pick"
      onPick={ignore}
      tierList="standard"
    />,
  );

  it("describes every commander by texts that are on the page", () => {
    expect(faces(pick)).toHaveLength(coRoster.length);
    for (const face of faces(pick)) {
      for (const id of face.describedBy!) expect(pick, face.label!).toContain(` id="${id}"`);
    }
  });

  it("locks a banned commander but keeps it in reach, to be read", () => {
    expect(faces(pick).filter((face) => face.isLocked)).toEqual([
      expect.objectContaining({ isDisabled: false, label: "Sturm, banned" }),
    ]);
  });

  it("says whose ban each is, and locks those from every seat", () => {
    const ban = faces(
      renderToStaticMarkup(
        <TierPicker
          bannedCoIds={new Set()}
          inheritedCoIds={new Set([banned])}
          mode="ban"
          onSetTierBanned={ignore}
          onToggleBan={ignore}
          partialMarks={new Map([[andy, { label: "seat 2", mark: null }]])}
          tierList="standard"
        />,
      ),
    ).filter((face) => face.label?.includes(","));
    expect(ban.map(({ isLocked, label }) => [label, isLocked])).toEqual([
      ["Sturm, banned for every seat", true],
      ["Andy, banned for seat 2", false],
    ]);
  });
});
