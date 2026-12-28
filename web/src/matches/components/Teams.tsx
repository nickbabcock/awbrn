/*
 * Sides in a team match: the letter tag, the host's key that moves a seat
 * between sides, and the match's shape figure. No team colors: army colors
 * stay the only hues on a row, and filled against quiet says which side is
 * yours.
 */

import { Menu } from "@ark-ui/react/menu";
import { useState } from "react";
import { FactionLogo } from "#/components/FactionLogo.tsx";
import { IconCheck, IconChevronDown } from "#/ui/icons.tsx";
import { teamChoices, teamLetter, teamShape } from "../teams.ts";
import { floating } from "#/ui/Popover.tsx";
import { Layer } from "#/ui/Layer.tsx";
import { useBackCloses } from "#/ui/useBackCloses.ts";
import { css } from "#styled/css";
import type { SystemStyleObject } from "#styled/types";

/** A side's letter. Yours is filled. */
export function TeamTag({
  isDecorative = false,
  isMine = false,
  isNew = false,
  onInk = false,
  size = 20,
  team,
}: {
  isDecorative?: boolean;
  isMine?: boolean;
  /** The side a seat would open (dashed). */
  isNew?: boolean;
  onInk?: boolean;
  size?: 18 | 20;
  team: number;
}) {
  const letter = teamLetter(team);
  return (
    <span
      aria-hidden={isDecorative ? true : undefined}
      aria-label={isDecorative ? undefined : `Team ${letter}${isMine ? ", yours" : ""}`}
      role={isDecorative ? undefined : "img"}
      className={css(
        styles.tag,
        size === 18 && styles.tagSmall,
        onInk ? styles.tagOnInk : styles.tagQuiet,
        isMine && styles.tagMine,
        isNew && styles.tagNew,
      )}
    >
      {letter}
    </span>
  );
}

/** The match's shape as a figure: `4v1`. */
export function TeamShape({
  teams,
  css: cssProp,
}: {
  teams: readonly number[];
  css?: SystemStyleObject;
}) {
  const shape = teamShape(teams);
  return (
    <span aria-label={`Shape ${shape}`} className={css(styles.shape, cssProp)}>
      {shape}
    </span>
  );
}

/**
 * The host's key at the end of a seat: its tag and a chevron, opening the
 * sides with their armies, then a new side.
 */
export function TeamKey({
  factionCodes,
  isDisabled = false,
  onChange,
  slotIndex,
  teams,
  viewerTeam,
}: {
  /** Every seat's army, by slot index. */
  factionCodes: readonly string[];
  isDisabled?: boolean;
  onChange: (team: number) => void;
  slotIndex: number;
  teams: readonly number[];
  viewerTeam: number | null;
}) {
  const team = teams[slotIndex]!;
  const [isOpen, setIsOpen] = useState(false);
  useBackCloses(isOpen, () => setIsOpen(false));
  return (
    <Menu.Root
      lazyMount
      onOpenChange={({ open }) => setIsOpen(open)}
      onSelect={({ value }) => {
        if (Number(value) !== team) onChange(Number(value));
      }}
      open={isOpen}
      positioning={{ placement: "bottom-end", gutter: 6 }}
      unmountOnExit
    >
      <Menu.Trigger
        aria-label={`Team ${teamLetter(team)}, seat ${slotIndex + 1}. Change team`}
        className={css(styles.key)}
        disabled={isDisabled}
        title="Change team"
      >
        <TeamTag isDecorative isMine={team === viewerTeam} team={team} />
        <IconChevronDown size={16} />
      </Menu.Trigger>
      <Layer>
        <Menu.Positioner>
          <Menu.Content className={css(floating, styles.menu)}>
            {teamChoices(teams, slotIndex).map((choice) => (
              <Menu.Item
                aria-label={
                  choice.isNew
                    ? "New team"
                    : `Team ${teamLetter(choice.team)}, seats ${choice.slots.map((slot) => slot + 1).join(", ")}`
                }
                className={css(styles.row, choice.isCurrent && styles.rowCurrent)}
                disabled={choice.isDisabled}
                key={choice.team}
                value={String(choice.team)}
              >
                <TeamTag
                  isDecorative
                  isMine={choice.team === viewerTeam}
                  isNew={choice.isNew}
                  team={choice.team}
                />
                <span className={css(styles.crests)}>
                  {choice.isNew
                    ? "New"
                    : choice.slots.map((slot) => (
                        <FactionLogo
                          factionCode={factionCodes[slot] ?? "os"}
                          isLabelHidden
                          key={slot}
                          size={14}
                        />
                      ))}
                </span>
                {choice.isCurrent ? <IconCheck className={css(styles.check)} size={16} /> : null}
              </Menu.Item>
            ))}
          </Menu.Content>
        </Menu.Positioner>
      </Layer>
    </Menu.Root>
  );
}

const styles = {
  tag: css.raw({
    display: "inline-grid",
    placeItems: "center",
    flexShrink: "0",
    inlineSize: "20px",
    blockSize: "20px",
    borderStyle: "solid",
    borderWidth: "1px",
    fontSize: "12.5",
    fontWeight: "800",
    lineHeight: "1",
  }),
  tagSmall: css.raw({ inlineSize: "18px", blockSize: "18px" }),
  tagQuiet: css.raw({
    borderColor: "[rgba(255, 255, 255, 0.06)]",
    backgroundColor: "paper.well",
    color: "text.secondary",
  }),
  tagMine: css.raw({ borderColor: "mark", backgroundColor: "mark", color: "mark.on" }),
  tagOnInk: css.raw({ borderColor: "ink.700", backgroundColor: "ink.700", color: "text" }),
  tagNew: css.raw({
    borderStyle: "dashed",
    borderColor: "rule.strong",
    backgroundColor: "transparent",
  }),
  shape: css.raw({
    display: "flex",
    fontSize: "13",
    fontWeight: "600",
    color: "text.secondary",
    whiteSpace: "nowrap",
  }),
  key: css.raw({
    display: "inline-flex",
    alignItems: "center",
    justifyContent: "center",
    gap: "1",
    flexShrink: "0",
    minBlockSize: { base: "36px", _phone: "44px" },
    paddingInline: "2",
    borderColor: "rule.strong",
    borderStyle: "solid",
    borderWidth: "1px",
    backgroundColor: { base: "sheet", _hover: "paper" },
    color: "text.secondary",
    cursor: "pointer",
  }),
  crests: css.raw({ display: "inline-flex", alignItems: "center", gap: "1" }),
  menu: css.raw({ inlineSize: "248px" }),
  row: css.raw({
    display: "flex",
    alignItems: "center",
    gap: "2",
    minBlockSize: "48px",
    paddingInline: "3",
    backgroundColor: { _highlighted: "paper.well" },
    cursor: { base: "pointer", _disabled: "not-allowed" },
    opacity: { _disabled: "0.45" },
  }),
  rowCurrent: css.raw({ backgroundColor: { base: "mark.wash", _highlighted: "mark.wash" } }),
  check: css.raw({ marginInlineStart: "auto" }),
};
