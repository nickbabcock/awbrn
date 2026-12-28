/*
 * Per-seat bans: the scope chips every ban editor starts with, the COs' editor
 * and the COs' read-back (one line per distinct list).
 */

import { useState, type ReactNode } from "react";
import { getCoById } from "#/co_roster.ts";
import { coTierBands, type CoTierList } from "#/co_tiers.ts";
import { CoFace } from "#/components/CoFace.tsx";
import { FactionLogo } from "#/components/FactionLogo.tsx";
import { TierPicker } from "#/play/TierPicker.tsx";
import { IconChevronUp } from "#/ui/icons.tsx";
import { onRadioGroupKeyDown } from "#/ui/radioGroup.ts";
import type { BanDraft } from "../ban_lists.ts";
import { banLines, setBans, type SeatBanLists } from "../co_bans.ts";
import { sidesOf, slotsOn, teamLetter } from "../teams.ts";
import { TeamTag } from "./Teams.tsx";
import { css } from "#styled/css";
import type { SystemStyleObject } from "#styled/types";

/** Faces a read-back line shows before its `+N` key. */
const LINE_FACES = { desktop: 4, phone: 3 };

type Scope = { kind: "all" } | { kind: "side"; team: number } | { kind: "seat"; slot: number };

/** Where each CO stands in a tier list, strongest first. */
function tierOrder(tierList: CoTierList): (coId: number) => number {
  const order = new Map(
    coTierBands(tierList)
      .flatMap((band) => band.cos)
      .map((co, index) => [co.awbwId, index]),
  );
  return (coId) => order.get(coId) ?? Number.MAX_SAFE_INTEGER;
}

/**
 * Whose bans an editor writes: All, then a chip per side of two or more
 * editable seats (a shortcut that writes to each of them), then a chip per
 * seat. In the lobby All and the seats people hold are locked.
 */
export function useBanScope<T>({
  draft,
  factionCodes,
  isAllLocked = false,
  isSticky = false,
  lockedSlots,
  names,
  teams,
}: {
  draft: BanDraft<T>;
  /** Every seat's army, by slot index. */
  factionCodes: readonly string[];
  isAllLocked?: boolean;
  /** Hold the chips under the sheet's head as the rest scrolls. */
  isSticky?: boolean;
  lockedSlots?: ReadonlySet<number>;
  /** Who holds each seat, where someone does. */
  names: readonly (string | null)[];
  teams: readonly number[];
}) {
  const seatCount = draft.seats.length;
  const isLocked = (slot: number) => lockedSlots?.has(slot) ?? false;
  const editable = (slots: readonly number[]) => slots.filter((slot) => !isLocked(slot));
  const firstEditable = editable(draft.seats.map((_, slot) => slot))[0];
  // Players can claim every open seat while the editor is open, and then
  // nothing here can change.
  const hasTarget = !isAllLocked || firstEditable !== undefined;
  const fallback: Scope = isAllLocked
    ? { kind: "seat", slot: firstEditable ?? 0 }
    : { kind: "all" };
  const [chosen, setScope] = useState<Scope>(fallback);
  const sides = sidesOf(teams).filter((team) => editable(slotsOn(teams, team)).length > 1);
  // The lobby keeps polling while the editor is open, so a player can claim
  // the chosen seat, or enough of a side, out from under it.
  const isChosenLive =
    chosen.kind === "all"
      ? !isAllLocked
      : chosen.kind === "side"
        ? sides.includes(chosen.team)
        : !isLocked(chosen.slot);
  const scope = isChosenLive ? chosen : fallback;
  const target: "all" | number[] =
    scope.kind === "all"
      ? "all"
      : scope.kind === "side"
        ? editable(slotsOn(teams, scope.team))
        : [scope.slot];
  const isQuiet = seatCount === 2;

  const all = new Set(draft.all);
  const own = draft.seats.map((list) => new Set(list));
  const reach = target === "all" ? draft.seats.map((_, slot) => slot) : target;
  const banned = new Set<T>(
    target === "all"
      ? draft.all
      : [...own[reach[0]!]!].filter((id) => reach.every((slot) => own[slot]!.has(id))),
  );
  const marks = new Map<T, { label: string; mark: ReactNode }>();
  for (const id of new Set(reach.flatMap((slot) => [...own[slot]!]))) {
    if (all.has(id) || banned.has(id)) continue;
    const holders = reach.filter((slot) => own[slot]!.has(id));
    const side = wholeSide(holders, teams);
    marks.set(id, {
      label:
        side !== null
          ? `Team ${teamLetter(side)}`
          : holders.length === 1
            ? `seat ${holders[0]! + 1}`
            : `seats ${holders.map((slot) => slot + 1).join(", ")}`,
      mark: <HoldersMark factionCodes={factionCodes} holders={holders} side={side} />,
    });
  }

  function chip(
    key: string,
    isOn: boolean,
    isChipLocked: boolean,
    label: string,
    onPress: () => void,
    body: ReactNode,
    cssProp?: SystemStyleObject,
  ) {
    return (
      <button
        aria-checked={isOn}
        aria-disabled={isChipLocked ? true : undefined}
        aria-label={label}
        key={key}
        onClick={isChipLocked ? undefined : onPress}
        role="radio"
        tabIndex={isOn ? 0 : -1}
        type="button"
        className={css(
          scopeChipStyles.chip,
          isQuiet && styles.chipQuiet,
          cssProp,
          isOn && scopeChipStyles.chipOn,
          isChipLocked && styles.chipLocked,
        )}
      >
        {body}
      </button>
    );
  }

  const chips = [
    chip("all", scope.kind === "all", isAllLocked, "All", () => setScope({ kind: "all" }), "All"),
    ...sides.map((team) => {
      const slots = editable(slotsOn(teams, team));
      return chip(
        `side-${team}`,
        scope.kind === "side" && scope.team === team,
        false,
        `Team ${teamLetter(team)}, seats ${slots.map((slot) => slot + 1).join(", ")}`,
        () => setScope({ kind: "side", team }),
        <>
          <TeamTag isDecorative team={team} />
          <span
            className={css(styles.crests, { display: { base: "inline-flex", _phone: "none" } })}
          >
            {slots.map((slot) => (
              <FactionLogo
                factionCode={factionCodes[slot] ?? "os"}
                isLabelHidden
                key={slot}
                size={14}
              />
            ))}
          </span>
        </>,
      );
    }),
    ...draft.seats.map((_, slot) => {
      const name = names[slot] ?? null;
      return chip(
        `seat-${slot}`,
        scope.kind === "seat" && scope.slot === slot,
        isLocked(slot),
        `Seat ${slot + 1}${name ? `, ${name}` : ""}`,
        () => setScope({ kind: "seat", slot }),
        <>
          <span className={css({ textStyle: "figure" })}>{slot + 1}</span>
          <FactionLogo factionCode={factionCodes[slot] ?? "os"} isLabelHidden size={14} />
          {name && !isQuiet ? (
            <span className={css(styles.chipName, styles.phoneHidden)}>{name}</span>
          ) : null}
        </>,
        scope.kind === "side" && target !== "all" && target.includes(slot)
          ? styles.chipReach
          : undefined,
      );
    }),
  ];

  return {
    /** What All bans, which a seat inherits. */
    all,
    /** What the target itself bans: every seat of it, for a side. */
    banned,
    chips: (
      <div
        aria-label="Banned for"
        onKeyDown={onRadioGroupKeyDown}
        role="radiogroup"
        className={css(scopeChipStyles.chips, !isSticky && styles.chips)}
      >
        {chips}
      </div>
    ),
    hasTarget,
    /** Bans only some of the target's seats hold: a corner mark, and those seats in words. */
    marks,
    target,
  };
}

/** The commanders' ban editor: whose bans, over the tier board. */
export function BanEditor({
  draft,
  onChange,
  tierList,
  ...seats
}: {
  draft: BanDraft;
  factionCodes: readonly string[];
  isAllLocked?: boolean;
  lockedSlots?: ReadonlySet<number>;
  names: readonly (string | null)[];
  onChange: (draft: BanDraft) => void;
  teams: readonly number[];
  tierList: CoTierList;
}) {
  const { all, banned, chips, hasTarget, marks, target } = useBanScope({ draft, ...seats });
  return (
    <div className={css(styles.editor)}>
      {chips}
      <TierPicker
        bannedCoIds={banned}
        inheritedCoIds={target === "all" ? undefined : all}
        isDisabled={!hasTarget}
        mode="ban"
        onSetTierBanned={(coIds, isBanned) => onChange(setBans(draft, target, coIds, isBanned))}
        onToggleBan={(coId) => onChange(setBans(draft, target, [coId], !banned.has(coId)))}
        partialMarks={marks}
        tierList={tierList}
      />
    </div>
  );
}

/** The side the seats make up exactly, when it holds more than one seat; else null. */
function wholeSide(holders: readonly number[], teams: readonly number[]): number | null {
  const side = teams.length > 0 ? teams[holders[0]!]! : null;
  const sideSlots = side === null ? [] : slotsOn(teams, side);
  return side !== null &&
    sideSlots.length > 1 &&
    sideSlots.every((slot) => holders.includes(slot)) &&
    holders.length === sideSlots.length
    ? side
    : null;
}

/**
 * Which seats ban a CO: the side's tag for a whole side, the seat's crest for
 * one, else how many. Decorative: the key names the seats in words.
 */
function HoldersMark({
  factionCodes,
  holders,
  side,
}: {
  factionCodes: readonly string[];
  holders: readonly number[];
  side: number | null;
}) {
  if (side !== null) {
    return (
      <span className={css(styles.sideMark)}>
        <TeamTag isDecorative team={side} />
      </span>
    );
  }
  if (holders.length === 1) {
    return (
      <span className={css({ display: "flex" }, styles.badge)}>
        <FactionLogo factionCode={factionCodes[holders[0]!] ?? "os"} isLabelHidden size={14} />
      </span>
    );
  }
  return (
    <span className={css({ display: "flex" }, styles.badge, { textStyle: "figure" })}>
      {holders.length}
    </span>
  );
}

/**
 * The read-back: one line per distinct list, each labeled by its side's tag
 * and its seats' crests, and openable in place to its whole list.
 */
export function BanLines({
  factionCodes,
  lists,
  teams,
  tierList,
  viewerSlots = [],
  viewerTeam = null,
}: {
  factionCodes: readonly string[];
  lists: SeatBanLists;
  teams: readonly number[];
  tierList: CoTierList;
  /** The viewer's seats: their line takes the YOU fill. */
  viewerSlots?: readonly number[];
  viewerTeam?: number | null;
}) {
  const [openLine, setOpenLine] = useState<number | null>(null);
  const lines = banLines(lists, teams, factionCodes.length, tierOrder(tierList));
  return (
    <div aria-label="Banned, by seat" role="list" className={css(styles.lines)}>
      {lines.map((line, index) => {
        const isOpen = openLine === index;
        const isWholeSide =
          line.team !== null && slotsOn(teams, line.team).length === line.slots.length;
        const isMine = line.slots.some((slot) => viewerSlots.includes(slot));
        const label = `${line.team === null ? "" : `Team ${teamLetter(line.team)}, `}seats ${line.slots.map((slot) => slot + 1).join(", ")}${isMine ? ", yours" : ""}`;
        const shown = isOpen ? line.coIds : line.coIds.slice(0, LINE_FACES.desktop);
        const more = (count: number) => line.coIds.length - count;
        return (
          <div
            key={index}
            role="listitem"
            className={css(styles.line, isOpen && styles.lineOpen, isMine && styles.lineMine)}
          >
            <span aria-label={label} role="img" className={css(styles.lineLabel)}>
              {line.team !== null ? (
                <TeamTag isDecorative isMine={line.team === viewerTeam} team={line.team} />
              ) : null}
              {isWholeSide ? null : (
                <span className={css(styles.crests)}>
                  {line.slots.map((slot) => (
                    <FactionLogo
                      factionCode={factionCodes[slot] ?? "os"}
                      isLabelHidden
                      key={slot}
                      size={14}
                    />
                  ))}
                </span>
              )}
            </span>
            <span className={css(styles.lineFaces, isOpen && styles.lineFacesOpen)}>
              {line.coIds.length === 0 ? (
                <span className={css({ textStyle: "body", color: "text.secondary" })}>None</span>
              ) : (
                shown.map((coId, position) => {
                  const co = getCoById(coId);
                  return co ? (
                    <CoFace
                      coKey={co.key}
                      key={coId}
                      css={css.raw(
                        styles.lineFace,
                        position === line.allStart && position > 0 && styles.allGap,
                        !isOpen &&
                          position === LINE_FACES.phone && {
                            display: { base: "inline-grid", _phone: "none" },
                          },
                      )}
                    />
                  ) : null;
                })
              )}
            </span>
            <span className={css(styles.moreCell)}>
              {isOpen ? (
                <button
                  aria-expanded="true"
                  aria-label="Show fewer"
                  onClick={() => setOpenLine(null)}
                  type="button"
                  className={css(styles.more)}
                >
                  <IconChevronUp size={16} />
                </button>
              ) : (
                <>
                  {more(LINE_FACES.desktop) > 0 ? (
                    <MoreKey
                      count={more(LINE_FACES.desktop)}
                      onOpen={() => setOpenLine(index)}
                      total={line.coIds.length}
                      css={{ display: { base: "inline-grid", _phone: "none" } }}
                    />
                  ) : null}
                  {more(LINE_FACES.phone) > 0 ? (
                    <MoreKey
                      count={more(LINE_FACES.phone)}
                      onOpen={() => setOpenLine(index)}
                      total={line.coIds.length}
                      css={styles.desktopHidden}
                    />
                  ) : null}
                </>
              )}
            </span>
          </div>
        );
      })}
    </div>
  );
}

function MoreKey({
  count,
  onOpen,
  total,
  css: cssProp,
}: {
  count: number;
  onOpen: () => void;
  total: number;
  css: SystemStyleObject;
}) {
  return (
    <button
      aria-expanded="false"
      aria-label={`Show all ${total} bans`}
      onClick={onOpen}
      type="button"
      className={css(styles.more, { textStyle: "figure" }, cssProp)}
    >
      +{count}
    </button>
  );
}

const scopeChipStyles = {
  // The chips hold still under the sheet's head while the tiers scroll.
  chips: css.raw({
    display: "flex",
    position: "sticky",
    insetBlockStart: "{sizes.sheetHead}",
    zIndex: "1",
    flexWrap: "wrap",
    gap: { base: "2", _phone: "1" },
    paddingBlock: "3.5",
    paddingInline: { base: "5", _phone: "4" },
    borderBlockEndColor: "rule",
    borderBlockEndStyle: "solid",
    borderBlockEndWidth: "1px",
    backgroundColor: "sheet",
  }),
  chip: css.raw({
    display: "inline-flex",
    alignItems: "center",
    gap: "1.5",
    justifyContent: "center",
    minBlockSize: { base: "34px", _phone: "44px" },
    minInlineSize: { _phone: "44px" },
    paddingInline: { base: "3", _phone: "2" },
    borderColor: "rule.strong",
    borderStyle: "solid",
    borderWidth: "1px",
    backgroundColor: { base: "sheet", _hover: "paper" },
    color: "text",
    font: "inherit",
    fontSize: "13.5",
    fontWeight: "650",
    cursor: "pointer",
  }),
  chipOn: css.raw({
    borderColor: "mark",
    backgroundColor: { base: "mark", _hover: "mark" },
    color: "mark.on",
  }),
};

const styles = {
  editor: css.raw({ display: "grid" }),
  // The briefing under them is what holds still here.
  chips: css.raw({ position: "static" }),
  chipQuiet: css.raw({ borderColor: "rule" }),
  chipReach: css.raw({ backgroundColor: { base: "mark.wash", _hover: "mark.wash" } }),
  // Locked, in the one look every locked thing in the ban editor takes.
  chipLocked: css.raw({
    borderColor: "transparent",
    backgroundColor: { base: "paper.well", _hover: "paper.well" },
    color: "text.tertiary",
    cursor: "default",
  }),
  chipName: css.raw({
    maxInlineSize: "120px",
    overflow: "hidden",
    textOverflow: "ellipsis",
    whiteSpace: "nowrap",
  }),
  crests: css.raw({
    display: "inline-flex",
    alignItems: "center",
    gap: "[3px]",
  }),
  badge: css.raw({
    display: "inline-grid",
    placeItems: "center",
    minInlineSize: "20px",
    blockSize: "20px",
    paddingInline: "[3px]",
    borderColor: "rule.strong",
    borderStyle: "solid",
    borderWidth: "1px",
    backgroundColor: "sheet",
    color: "text.secondary",
    fontSize: "12",
  }),
  sideMark: css.raw({ display: "flex", boxShadow: "0 0 0 2px {colors.text}" }),
  lines: css.raw({
    flexDirection: "column",
    display: "grid",
    gridTemplateColumns: "auto minmax(0, 1fr) 40px",
    columnGap: "3",
    rowGap: "1",
    padding: "1.5",
    backgroundColor: "paper",
  }),
  line: css.raw({
    display: "grid",
    gridColumn: "1 / -1",
    gridTemplateColumns: "subgrid",
    alignItems: "center",
    minBlockSize: { base: "40px", _phone: "48px" },
    paddingInline: "1.5",
  }),
  lineOpen: css.raw({ alignItems: "start", paddingBlock: "1" }),
  lineMine: css.raw({ backgroundColor: "mark.wash" }),
  lineLabel: css.raw({ display: "inline-flex", alignItems: "center", gap: "1.5" }),
  lineFaces: css.raw({
    display: "flex",
    alignItems: "center",
    gap: "1",
    minInlineSize: "0",
    overflow: "hidden",
  }),
  lineFacesOpen: css.raw({ flexWrap: "wrap" }),
  lineFace: css.raw({ flexShrink: "0" }),
  allGap: css.raw({ marginInlineStart: "2" }),
  moreCell: css.raw({ display: "flex", justifyContent: "flex-end" }),
  more: css.raw({
    display: "inline-grid",
    placeItems: "center",
    inlineSize: "40px",
    blockSize: { base: "32px", _phone: "44px" },
    padding: "0",
    borderColor: "rule.strong",
    borderStyle: "solid",
    borderWidth: "1px",
    backgroundColor: "sheet",
    color: "text",
    fontSize: "13",
    fontWeight: "650",
    cursor: "pointer",
  }),
  phoneHidden: css.raw({ display: { _phone: "none" } }),
  desktopHidden: css.raw({ display: { base: "none", _phone: "inline-grid" } }),
};
