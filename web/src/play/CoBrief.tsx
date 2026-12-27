import { HStack, Stack, VStack } from "@astryxdesign/core/Stack";
import * as stylex from "@stylexjs/stylex";
import type { ReactNode } from "react";
import { getCoAbilities, type CoPowerText } from "#/co_abilities.ts";
import { coRoster, getCoById, type CoRosterEntry } from "#/co_roster.ts";
import { STAR } from "#/play/star.ts";
import { awbrnVars } from "#/themes/awbrnTokens.stylex.ts";
import { factionColorVar } from "#/ui/faction_colors.ts";
import { pageLayout } from "#/ui/pageLayout.stylex.ts";
import { shellVars } from "#/ui/shell.stylex.ts";

/** What describes a commander's key: its texts in the briefing named `briefId`. */
export function coBriefIds(briefId: string, coKey: string): string {
  return ["day", "power", "super"].map((part) => `${briefId}-${part}-${coKey}`).join(" ");
}

/**
 * A commander's name and powers, over the faces it is picked from. Every
 * commander's text is laid in the same cells and only one is seen, so the
 * longest sets the size and the faces under it never move.
 */
export function CoBrief({
  coId,
  factionCode,
  id,
  isBanned = false,
  isInSheet = false,
  isMarked = false,
}: {
  coId: number | null;
  /** The picking player's army. */
  factionCode: string | null;
  id: string;
  isBanned?: boolean;
  /** In a modal sheet: beside the faces where it is wide enough, else held under its head. */
  isInSheet?: boolean;
  /** In the army's full color: the pick, where others can be looked at. */
  isMarked?: boolean;
}) {
  const shown = getCoById(coId);
  const cells = (
    part: string,
    body: (co: CoRosterEntry) => ReactNode,
    xstyle: stylex.StyleXStyles,
  ) => (
    <Stack xstyle={[styles.stack, xstyle]}>
      {coRoster.map((co) => (
        <Stack
          id={`${id}-${part}-${co.key}`}
          key={co.key}
          xstyle={[styles.cell, co === shown && styles.shown]}
        >
          {body(co)}
        </Stack>
      ))}
    </Stack>
  );
  return (
    <Stack
      xstyle={[
        styles.brief,
        isInSheet && [styles.inSheet, sideStyles.brief],
        factionCode !== null &&
          (isMarked
            ? styles.ground(
                factionColorVar(factionCode, "accent"),
                factionColorVar(factionCode, "on"),
              )
            : styles.ground(factionColorVar(factionCode, "wash"), awbrnVars.textOnInkStrong)),
      ]}
    >
      {cells("name", (co) => co.displayName, [styles.name, isInSheet && sideStyles.name])}
      {shown ? null : (
        <Stack xstyle={[styles.name, isInSheet && sideStyles.name]}>No commander</Stack>
      )}
      {isBanned ? (
        <Stack as="span" xstyle={[styles.banned, isInSheet && sideStyles.banned]}>
          Banned
        </Stack>
      ) : null}
      <Stack as="span" xstyle={[styles.dayLabel, isInSheet && sideStyles.dayLabel]}>
        Every day
      </Stack>
      {cells("day", (co) => getCoAbilities(co.key)?.dayToDay ?? "None", [
        styles.day,
        isInSheet && sideStyles.day,
      ])}
      {cells(
        "power",
        (co) => (
          <Power label="Power" power={getCoAbilities(co.key)?.power ?? null} />
        ),
        [styles.power, isInSheet && sideStyles.power],
      )}
      {cells(
        "super",
        (co) => (
          <Power label="Super" power={getCoAbilities(co.key)?.superPower ?? null} />
        ),
        [styles.superPower, isInSheet && sideStyles.superPower],
      )}
    </Stack>
  );
}

function Power({ label, power }: { label: string; power: CoPowerText | null }) {
  return (
    <VStack gap={0} xstyle={styles.powerText}>
      <HStack as="span" xstyle={styles.cost}>
        {label}
        {power ? <Stars count={power.stars} /> : null}
      </HStack>
      <b {...stylex.props(styles.powerName)}>{power?.name ?? "None"}</b>
      {power ? <span {...stylex.props(styles.effect)}>{power.effect}</span> : null}
    </VStack>
  );
}

function Stars({ count }: { count: number }) {
  return (
    <svg
      aria-label={`${count} stars`}
      fill="currentColor"
      height={12}
      role="img"
      viewBox={`0 0 ${count * 16} 16`}
      width={count * 12}
    >
      {Array.from({ length: count }, (_, index) => (
        <path d={STAR} key={index} transform={`translate(${index * 16} 0)`} />
      ))}
    </svg>
  );
}

const styles = stylex.create({
  // It stays over the faces while they scroll, so a tap low down is still read.
  brief: {
    position: "sticky",
    insetBlockStart: `calc(${shellVars.topBarSpace} + ${shellVars.noticeSpace} + env(safe-area-inset-top, 0px))`,
    zIndex: 1,
    display: "grid",
    gridTemplateColumns: {
      default: "repeat(3, minmax(0, 1fr))",
      [pageLayout.phoneMedia]: "minmax(0, 1fr) auto auto",
    },
    gridTemplateRows: { default: "auto 18px auto", [pageLayout.phoneMedia]: "24px auto auto auto" },
    columnGap: { default: "24px", [pageLayout.phoneMedia]: "10px" },
    rowGap: { default: 0, [pageLayout.phoneMedia]: "6px" },
    paddingBlock: { default: "16px 18px", [pageLayout.phoneMedia]: "6px" },
    paddingInline: { default: "20px", [pageLayout.phoneMedia]: "16px" },
    backgroundColor: awbrnVars.ink700,
    color: awbrnVars.textOnInkStrong,
    fontSize: { default: awbrnVars.text14, [pageLayout.phoneMedia]: awbrnVars.text13 },
    fontWeight: 550,
    lineHeight: { default: "19px", [pageLayout.phoneMedia]: "16px" },
  },
  inSheet: {
    insetBlockStart: awbrnVars.sheetHead,
  },
  ground: (color: string, on: string) => ({
    backgroundColor: color,
    color: on,
  }),
  stack: {
    display: "grid",
    minInlineSize: 0,
  },
  cell: {
    display: "block",
    gridArea: "1 / 1",
    minInlineSize: 0,
    visibility: "hidden",
  },
  shown: {
    visibility: "visible",
  },
  name: {
    gridArea: { default: "1 / 1 / 2 / 3", [pageLayout.phoneMedia]: "1 / 1" },
    marginBlockEnd: { default: "10px", [pageLayout.phoneMedia]: 0 },
    fontSize: { default: "34px", [pageLayout.phoneMedia]: "22px" },
    fontStretch: "125%",
    fontWeight: 900,
    letterSpacing: "-0.025em",
    lineHeight: { default: "40px", [pageLayout.phoneMedia]: "24px" },
    whiteSpace: "nowrap",
  },
  banned: {
    display: "block",
    gridArea: { default: "1 / 3", [pageLayout.phoneMedia]: "1 / 2" },
    justifySelf: "end",
    alignSelf: "center",
    marginBlockEnd: { default: "10px", [pageLayout.phoneMedia]: 0 },
    paddingInline: { default: "10px", [pageLayout.phoneMedia]: "7px" },
    backgroundColor: awbrnVars.ink950,
    color: awbrnVars.textOnInkStrong,
    fontSize: { default: awbrnVars.text14, [pageLayout.phoneMedia]: awbrnVars.text12 },
    fontWeight: 800,
    lineHeight: { default: "28px", [pageLayout.phoneMedia]: "20px" },
  },
  dayLabel: {
    display: "block",
    gridArea: { default: "2 / 1", [pageLayout.phoneMedia]: "1 / 3" },
    fontSize: awbrnVars.text12,
    fontWeight: 750,
    lineHeight: { default: "18px", [pageLayout.phoneMedia]: "24px" },
  },
  day: {
    gridArea: { default: "3 / 1", [pageLayout.phoneMedia]: "2 / 1 / 3 / 4" },
    marginBlockStart: { default: "2px", [pageLayout.phoneMedia]: "-6px" },
  },
  power: {
    gridArea: { default: "2 / 2 / 4 / 3", [pageLayout.phoneMedia]: "3 / 1 / 4 / 4" },
  },
  superPower: {
    gridArea: { default: "2 / 3 / 4 / 4", [pageLayout.phoneMedia]: "4 / 1 / 5 / 4" },
  },
  powerText: {
    display: "grid",
    gridTemplateColumns: {
      default: "minmax(0, 1fr)",
      [pageLayout.phoneMedia]: "minmax(0, 1fr) auto",
    },
    alignContent: "start",
  },
  cost: {
    gridArea: { default: "auto", [pageLayout.phoneMedia]: "1 / 2" },
    flexDirection: { default: "row", [pageLayout.phoneMedia]: "row-reverse" },
    alignItems: "center",
    gap: "7px",
    fontSize: awbrnVars.text12,
    fontWeight: 750,
    lineHeight: "18px",
  },
  powerName: {
    fontSize: { default: awbrnVars.text16, [pageLayout.phoneMedia]: awbrnVars.text14 },
    fontStretch: "112%",
    fontWeight: 850,
    lineHeight: { default: "22px", [pageLayout.phoneMedia]: "18px" },
    whiteSpace: "nowrap",
  },
  effect: {
    gridColumn: "1 / -1",
  },
});

// In a sheet with the width, one column of its parts.
const sideStyles = stylex.create({
  brief: {
    gridTemplateColumns: {
      default: "repeat(3, minmax(0, 1fr))",
      [pageLayout.phoneMedia]: "minmax(0, 1fr) auto auto",
      [pageLayout.wideSheetMedia]: "minmax(0, 1fr)",
    },
    gridTemplateRows: {
      default: "auto 18px auto",
      [pageLayout.phoneMedia]: "24px auto auto auto",
      [pageLayout.wideSheetMedia]: "auto",
    },
    alignContent: "start",
  },
  name: {
    gridArea: {
      default: "1 / 1 / 2 / 3",
      [pageLayout.phoneMedia]: "1 / 1",
      [pageLayout.wideSheetMedia]: "1 / 1",
    },
  },
  banned: {
    gridArea: {
      default: "1 / 3",
      [pageLayout.phoneMedia]: "1 / 2",
      [pageLayout.wideSheetMedia]: "1 / 1",
    },
  },
  dayLabel: {
    gridArea: {
      default: "2 / 1",
      [pageLayout.phoneMedia]: "1 / 3",
      [pageLayout.wideSheetMedia]: "2 / 1",
    },
  },
  day: {
    gridArea: {
      default: "3 / 1",
      [pageLayout.phoneMedia]: "2 / 1 / 3 / 4",
      [pageLayout.wideSheetMedia]: "3 / 1",
    },
    marginBlockEnd: { default: 0, [pageLayout.wideSheetMedia]: "16px" },
  },
  power: {
    gridArea: {
      default: "2 / 2 / 4 / 3",
      [pageLayout.phoneMedia]: "3 / 1 / 4 / 4",
      [pageLayout.wideSheetMedia]: "4 / 1",
    },
    marginBlockEnd: { default: 0, [pageLayout.wideSheetMedia]: "16px" },
  },
  superPower: {
    gridArea: {
      default: "2 / 3 / 4 / 4",
      [pageLayout.phoneMedia]: "4 / 1 / 5 / 4",
      [pageLayout.wideSheetMedia]: "5 / 1",
    },
  },
});
