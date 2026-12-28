import type { ReactNode } from "react";
import { getCoAbilities, type CoPowerText } from "#/co_abilities.ts";
import { coRoster, getCoById, type CoRosterEntry } from "#/co_roster.ts";
import { STAR } from "#/play/star.ts";
import { css } from "#styled/css";
import type { SystemStyleObject } from "#styled/types";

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
    cssProp: SystemStyleObject,
  ) => (
    <div className={css(styles.stack, cssProp)}>
      {coRoster.map((co) => (
        <div
          id={`${id}-${part}-${co.key}`}
          key={co.key}
          className={css(styles.cell, co === shown && styles.shown)}
        >
          {body(co)}
        </div>
      ))}
    </div>
  );
  return (
    <div
      data-army={factionCode}
      className={css(
        styles.brief,
        isInSheet && [styles.inSheet, sideStyles.brief],
        factionCode !== null &&
          (isMarked
            ? { backgroundColor: "army.accent", color: "army.on" }
            : { backgroundColor: "army.wash", color: "text" }),
      )}
    >
      {cells("name", (co) => co.displayName, css.raw(styles.name, isInSheet && sideStyles.name))}
      {shown ? null : (
        <div
          className={css(
            { display: "flex", flexDirection: "column" },
            styles.name,
            isInSheet && sideStyles.name,
          )}
        >
          No commander
        </div>
      )}
      {isBanned ? (
        <span className={css(styles.banned, isInSheet && sideStyles.banned)}>Banned</span>
      ) : null}
      <span className={css(styles.dayLabel, isInSheet && sideStyles.dayLabel)}>Every day</span>
      {cells(
        "day",
        (co) => getCoAbilities(co.key)?.dayToDay ?? "None",
        css.raw(styles.day, isInSheet && sideStyles.day),
      )}
      {cells(
        "power",
        (co) => (
          <Power label="Power" power={getCoAbilities(co.key)?.power ?? null} />
        ),
        css.raw(styles.power, isInSheet && sideStyles.power),
      )}
      {cells(
        "super",
        (co) => (
          <Power label="Super" power={getCoAbilities(co.key)?.superPower ?? null} />
        ),
        css.raw(styles.superPower, isInSheet && sideStyles.superPower),
      )}
    </div>
  );
}

function Power({ label, power }: { label: string; power: CoPowerText | null }) {
  return (
    <div className={css(styles.powerText)}>
      <span className={css(styles.cost)}>
        {label}
        {power ? <Stars count={power.stars} /> : null}
      </span>
      <b className={css(styles.powerName)}>{power?.name ?? "None"}</b>
      {power ? <span className={css(styles.effect)}>{power.effect}</span> : null}
    </div>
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

const styles = {
  // It stays over the faces while they scroll, so a tap low down is still read.
  brief: css.raw({
    flexDirection: "column",
    position: "sticky",
    insetBlockStart:
      "calc(var(--top-bar-space) + var(--notice-space) + env(safe-area-inset-top, 0px))",
    zIndex: "1",
    display: "grid",
    gridTemplateColumns: { base: "repeat(3, minmax(0, 1fr))", _phone: "minmax(0, 1fr) auto auto" },
    gridTemplateRows: { base: "auto 18px auto", _phone: "24px auto auto auto" },
    columnGap: { base: "6", _phone: "2.5" },
    rowGap: { base: "0", _phone: "1.5" },
    paddingBlock: { base: "[16px 18px]", _phone: "1.5" },
    paddingInline: { base: "5", _phone: "4" },
    backgroundColor: "ink.700",
    color: "text",
    fontSize: { base: "14", _phone: "13" },
    fontWeight: "550",
    lineHeight: { base: "19px", _phone: "16px" },
  }),
  inSheet: css.raw({ insetBlockStart: "{sizes.sheetHead}" }),
  stack: css.raw({ display: "grid", minInlineSize: "0" }),
  cell: css.raw({
    flexDirection: "column",
    display: "block",
    gridArea: "1 / 1",
    minInlineSize: "0",
    visibility: "hidden",
  }),
  shown: css.raw({ visibility: "visible" }),
  name: css.raw({
    gridArea: { base: "1 / 1 / 2 / 3", _phone: "1 / 1" },
    marginBlockEnd: { base: "2.5", _phone: "0" },
    fontSize: { base: "[34px]", _phone: "22" },
    fontStretch: "125%",
    fontWeight: "900",
    letterSpacing: "-0.025em",
    lineHeight: { base: "40px", _phone: "24px" },
    whiteSpace: "nowrap",
  }),
  banned: css.raw({
    flexDirection: "column",
    display: "block",
    gridArea: { base: "1 / 3", _phone: "1 / 2" },
    justifySelf: "end",
    alignSelf: "center",
    marginBlockEnd: { base: "2.5", _phone: "0" },
    paddingInline: { base: "2.5", _phone: "[7px]" },
    backgroundColor: "ink.950",
    color: "text",
    fontSize: { base: "14", _phone: "12" },
    fontWeight: "800",
    lineHeight: { base: "28px", _phone: "20px" },
  }),
  dayLabel: css.raw({
    flexDirection: "column",
    display: "block",
    gridArea: { base: "2 / 1", _phone: "1 / 3" },
    fontSize: "12",
    fontWeight: "750",
    lineHeight: { base: "18px", _phone: "24px" },
  }),
  day: css.raw({
    gridArea: { base: "3 / 1", _phone: "2 / 1 / 3 / 4" },
    marginBlockStart: { base: "0.5", _phone: "[-6px]" },
  }),
  power: css.raw({ gridArea: { base: "2 / 2 / 4 / 3", _phone: "3 / 1 / 4 / 4" } }),
  superPower: css.raw({ gridArea: { base: "2 / 3 / 4 / 4", _phone: "4 / 1 / 5 / 4" } }),
  powerText: css.raw({
    flexDirection: "column",
    gap: "0",
    display: "grid",
    gridTemplateColumns: { base: "minmax(0, 1fr)", _phone: "minmax(0, 1fr) auto" },
    alignContent: "start",
  }),
  cost: css.raw({
    display: "flex",
    gridArea: { base: "auto", _phone: "1 / 2" },
    flexDirection: { base: "row", _phone: "row-reverse" },
    alignItems: "center",
    gap: "[7px]",
    fontSize: "12",
    fontWeight: "750",
    lineHeight: "18px",
  }),
  powerName: css.raw({
    fontSize: { base: "16", _phone: "14" },
    fontStretch: "112%",
    fontWeight: "850",
    lineHeight: { base: "22px", _phone: "18px" },
    whiteSpace: "nowrap",
  }),
  effect: css.raw({ gridColumn: "1 / -1" }),
};

// In a sheet with the width, one column of its parts.
const sideStyles = {
  brief: css.raw({
    gridTemplateColumns: {
      base: "repeat(3, minmax(0, 1fr))",
      _phone: "minmax(0, 1fr) auto auto",
      _wideSheet: "minmax(0, 1fr)",
    },
    gridTemplateRows: { base: "auto 18px auto", _phone: "24px auto auto auto", _wideSheet: "auto" },
    alignContent: "start",
  }),
  name: css.raw({ gridArea: { base: "1 / 1 / 2 / 3", _phone: "1 / 1", _wideSheet: "1 / 1" } }),
  banned: css.raw({ gridArea: { base: "1 / 3", _phone: "1 / 2", _wideSheet: "1 / 1" } }),
  dayLabel: css.raw({ gridArea: { base: "2 / 1", _phone: "1 / 3", _wideSheet: "2 / 1" } }),
  day: css.raw({
    gridArea: { base: "3 / 1", _phone: "2 / 1 / 3 / 4", _wideSheet: "3 / 1" },
    marginBlockEnd: { base: "0", _wideSheet: "4" },
  }),
  power: css.raw({
    gridArea: { base: "2 / 2 / 4 / 3", _phone: "3 / 1 / 4 / 4", _wideSheet: "4 / 1" },
    marginBlockEnd: { base: "0", _wideSheet: "4" },
  }),
  superPower: css.raw({
    gridArea: { base: "2 / 3 / 4 / 4", _phone: "4 / 1 / 5 / 4", _wideSheet: "5 / 1" },
  }),
};
