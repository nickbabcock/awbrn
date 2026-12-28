/*
 * Unit bans and Lab units: the editors, the read-back rows, and the one mark
 * of the Lab rule.
 */

import { useLayoutEffect, useState, type ReactNode } from "react";
import { getCoById } from "#/co_roster.ts";
import { CoFace } from "#/components/CoFace.tsx";
import { FactionLogo } from "#/components/FactionLogo.tsx";
import { terrainSpriteStyle, unitSpriteStyle } from "#/components/game_sprites.ts";
import { IconChevronDown, IconChevronUp, IconLock } from "#/ui/icons.tsx";
import type { UnitKind } from "#/wasm/awbrn_wasm.js";
import {
  isBannedForEverySeat,
  LAB_SPRITE_INDEX,
  setLabUnit,
  setUnitBans,
  unitCatalog,
  unitGroups,
  unitName,
  type UnitRules,
} from "../unit_rules.ts";
import { useBanScope } from "./SeatBans.tsx";
import { TeamTag } from "./Teams.tsx";
import { css } from "#styled/css";
import { Stack } from "#styled/jsx";
import type { SystemStyleObject } from "#styled/types";

/** The rule's one phrase, everywhere it is said. */
export const LAB_RULE = "Needs your own Lab";

/** A unit sprite at 2x, in the reader's army. */
export function UnitSprite({
  factionCode,
  isLabeled = false,
  kind,
  css: cssProp,
}: {
  factionCode: string;
  /** Named for assistive tech and the pointer; otherwise decorative. */
  isLabeled?: boolean;
  kind: UnitKind;
  css?: SystemStyleObject;
}) {
  return (
    <span
      aria-hidden={isLabeled ? undefined : "true"}
      aria-label={isLabeled ? unitName(kind) : undefined}
      role={isLabeled ? "img" : undefined}
      style={unitSpriteStyle(kind, factionCode, 2) ?? undefined}
      title={isLabeled ? unitName(kind) : undefined}
      className={css(styles.sprite, cssProp)}
    />
  );
}

/** The Lab rule's mark: `Lab`, or locked while you own no Lab. Its name is the rule. */
export function LabTag({ id, isLocked = false }: { id?: string; isLocked?: boolean }) {
  return (
    <span
      aria-label={LAB_RULE}
      id={id}
      role="img"
      title={LAB_RULE}
      className={css(styles.tag, isLocked && styles.tagLocked)}
    >
      {isLocked ? <IconLock size={12} className={css(styles.tagLock)} /> : null}
      Lab
    </span>
  );
}

/** Every unit, a row to a domain. */
function UnitBoard({
  cell,
  groupKey,
}: {
  cell: (kind: UnitKind) => ReactNode;
  /** What stands at a row's head; without one, its name. */
  groupKey?: (name: string, kinds: UnitKind[]) => ReactNode;
}) {
  return (
    <div className={css(styles.groups)}>
      {unitGroups.map(({ group, name }) => {
        const kinds = unitCatalog
          .filter((entry) => entry.group === group)
          .map((entry) => entry.kind);
        return (
          <div aria-label={name} key={group} role="group" className={css(styles.group)}>
            {groupKey ? (
              groupKey(name, kinds)
            ) : (
              <b aria-hidden="true" className={css(styles.groupName, styles.groupHead)}>
                {name}
              </b>
            )}
            <div className={css(styles.cells)}>{kinds.map(cell)}</div>
          </div>
        );
      })}
    </div>
  );
}

/** One unit to press, with its marks: Lab at the start, whose ban it is at the end. */
function UnitCell({
  corner,
  factionCode,
  isBanned,
  isDisabled = false,
  isLab = false,
  isListed = false,
  isPressed,
  kind,
  onPress,
  state,
}: {
  corner?: ReactNode;
  factionCode: string;
  isBanned: boolean;
  isDisabled?: boolean;
  isLab?: boolean;
  /** On the list this board makes. */
  isListed?: boolean;
  isPressed: boolean;
  kind: UnitKind;
  onPress: () => void;
  /** What the marks say, in words. */
  state: readonly (string | false | undefined)[];
}) {
  return (
    <button
      aria-disabled={isDisabled ? true : undefined}
      aria-label={[unitName(kind), ...state.filter(Boolean)].join(", ")}
      aria-pressed={isPressed}
      onClick={isDisabled ? undefined : onPress}
      type="button"
      className={css(
        styles.key,
        styles.cell,
        isListed && styles.cellListed,
        isDisabled && styles.cellLocked,
      )}
    >
      <span className={css(styles.art)}>
        <UnitSprite
          factionCode={factionCode}
          kind={kind}
          css={css.raw(isBanned && styles.spriteBanned)}
        />
        {isBanned ? <BannedBar /> : null}
      </span>
      <span className={css(styles.cellName, isBanned && styles.cellNameBanned)}>
        {unitName(kind)}
      </span>
      {isLab ? (
        <span aria-hidden="true" className={css(styles.cellMark, styles.cellLab)}>
          Lab
        </span>
      ) : null}
      {corner ? (
        <span aria-hidden="true" className={css(styles.cellMark, styles.cellCorner)}>
          {corner}
        </span>
      ) : null}
    </button>
  );
}

/**
 * The unit ban editor: whose bans, over every unit. A press bans a unit or
 * lifts its ban, and a row's key does so for the row.
 */
export function UnitBanEditor({
  factionCode,
  onChange,
  rules,
  ...seats
}: {
  /** The army units are drawn in, but for one seat's own bans. */
  factionCode: string;
  factionCodes: readonly string[];
  isAllLocked?: boolean;
  lockedSlots?: ReadonlySet<number>;
  names: readonly (string | null)[];
  onChange: (rules: UnitRules) => void;
  rules: UnitRules;
  teams: readonly number[];
}) {
  const { all, banned, chips, hasTarget, marks, target } = useBanScope({
    draft: rules.bans,
    isSticky: true,
    ...seats,
  });
  const inherited: ReadonlySet<UnitKind> = target === "all" ? new Set() : all;
  const [only, second] = target === "all" ? [] : target;
  const army =
    (second === undefined && only !== undefined ? seats.factionCodes[only] : null) ?? factionCode;
  const set = (kinds: readonly UnitKind[], isBanned: boolean) =>
    onChange(setUnitBans(rules, target, kinds, isBanned));
  return (
    <div className={css(styles.editor)}>
      {chips}
      <UnitBoard
        cell={(kind) => {
          const isInherited = inherited.has(kind);
          const isBanned = isInherited || banned.has(kind);
          const mark = isBanned ? undefined : marks.get(kind);
          const isLab = rules.labUnits.includes(kind);
          return (
            <UnitCell
              corner={isInherited ? <span className={css(styles.cellAll)}>All</span> : mark?.mark}
              factionCode={army}
              isBanned={isBanned}
              isDisabled={isInherited || !hasTarget}
              isLab={isLab}
              isPressed={isBanned}
              key={kind}
              kind={kind}
              onPress={() => set([kind], !isBanned)}
              state={[
                isInherited ? "banned for every seat" : isBanned && "banned",
                mark && `banned for ${mark.label}`,
                isLab && "Lab only",
              ]}
            />
          );
        }}
        groupKey={(name, kinds) => {
          const own = kinds.filter((kind) => !inherited.has(kind));
          const isBanned = own.every((kind) => banned.has(kind));
          const word = isBanned ? "Allow all" : "Ban all";
          return (
            <button
              aria-label={`${word}, ${name}`}
              disabled={!hasTarget || own.length === 0}
              onClick={() => set(own, !isBanned)}
              type="button"
              className={css(styles.key, styles.groupKey)}
            >
              <b className={css(styles.groupName)}>{name}</b>
              {word}
            </button>
          );
        }}
      />
    </div>
  );
}

/** The Lab list's editor: what a player builds only while they own a Lab. */
export function LabUnitEditor({
  factionCode,
  onChange,
  rules,
}: {
  factionCode: string;
  onChange: (rules: UnitRules) => void;
  rules: UnitRules;
}) {
  return (
    <div className={css(styles.editor)}>
      <div className={css(styles.labHead)}>
        <span
          aria-hidden="true"
          style={terrainSpriteStyle(LAB_SPRITE_INDEX, 2)}
          className={css(styles.sprite)}
        />
        <span className={css(styles.labRule)}>{LAB_RULE}</span>
      </div>
      <UnitBoard
        cell={(kind) => {
          const isLab = rules.labUnits.includes(kind);
          const isBanned = isBannedForEverySeat(rules.bans, kind);
          return (
            <UnitCell
              factionCode={factionCode}
              isBanned={isBanned}
              isListed={isLab}
              isPressed={isLab}
              key={kind}
              kind={kind}
              onPress={() => onChange(setLabUnit(rules, kind, !isLab))}
              state={[isBanned && "banned"]}
            />
          );
        }}
      />
    </div>
  );
}

/** A bar through a banned unit; its outline stays readable. */
function BannedBar({ isSmall = false }: { isSmall?: boolean }) {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 40 40"
      className={css(styles.bar, isSmall && styles.barSmall)}
    >
      <path d="M4 36 36 4" />
    </svg>
  );
}

/** The read-back's well: a Paper grid whose rows share three columns (label, items, the row's key). */
export function RuleWell({ children }: { children: ReactNode }) {
  return <div className={css(styles.well)}>{children}</div>;
}

/** How many `size`px items, `gap` apart, the measured box holds; null until measured. */
function useFit(size: number, gap: number) {
  // Held in state, so the span a reopened row mounts is observed afresh.
  const [element, setElement] = useState<HTMLSpanElement | null>(null);
  const [fit, setFit] = useState<number | null>(null);
  useLayoutEffect(() => {
    if (!element) return;
    const observer = new ResizeObserver(([entry]) => {
      if (entry) setFit(Math.max(1, Math.floor((entry.contentRect.width + gap) / (size + gap))));
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, [element, size, gap]);
  return [setElement, fit] as const;
}

/**
 * One read-back row. It shows as many items as its width holds, then a `+N`
 * key (a chevron when all fit) that opens it in place: unit rows into a list
 * of names, the COs row into all its faces.
 */
function RuleRow({
  itemSize,
  items,
  label,
  name,
  named,
  note,
}: {
  itemSize: number;
  items: readonly ReactNode[];
  label: ReactNode;
  /** The row in words, which its key and its label say. */
  name: string;
  /** The opened row's list of names; without one, the row opens only to wrap its items. */
  named?: ReactNode;
  /** Said under the closed row's items, and on the opened row's key line. */
  note?: string;
}) {
  const [isOpen, setIsOpen] = useState(false);
  const gap = itemSize > 36 ? 4 : 6;
  const [itemsRef, fit] = useFit(itemSize, gap);
  const shown = fit === null ? items : items.slice(0, fit);
  const more = items.length - shown.length;
  const hasKey = more > 0 || named !== undefined;
  const isNamedOpen = isOpen && named !== undefined;
  const opener = isOpen ? (
    <button
      aria-expanded="true"
      aria-label={`Show fewer, ${name}`}
      onClick={() => setIsOpen(false)}
      type="button"
      className={css(styles.rowKey)}
    >
      <IconChevronUp size={16} />
    </button>
  ) : hasKey ? (
    <button
      aria-expanded="false"
      aria-label={`${named === undefined ? `Show all ${items.length}` : "Show names"}, ${name}`}
      onClick={() => setIsOpen(true)}
      type="button"
      className={css(styles.rowKey, more > 0 && { textStyle: "figure" })}
    >
      {more > 0 ? `+${more}` : <IconChevronDown size={16} />}
    </button>
  ) : null;

  return (
    <>
      <div className={css(styles.row, !isOpen && note !== undefined && styles.rowNoted)}>
        <span aria-label={name} role="img" className={css(styles.rowLabel)}>
          {label}
        </span>
        <div className={css(styles.rowBody)}>
          {isNamedOpen ? (
            note ? (
              <span className={css(styles.note)}>{note}</span>
            ) : null
          ) : (
            <span
              ref={itemsRef}
              className={css(
                styles.items,
                isOpen && styles.itemsOpen,
                gap === 4 && styles.itemsTight,
              )}
            >
              {isOpen ? items : shown}
            </span>
          )}
          {!isOpen && note ? <span className={css(styles.note)}>{note}</span> : null}
        </div>
        <span className={css(styles.keyCell)}>{opener}</span>
      </div>
      {isNamedOpen ? named : null}
    </>
  );
}

/** The read-back's row of commanders: the bans every seat shares. */
export function CoRow({ coIds, label }: { coIds: readonly number[]; label: string }) {
  const cos = coIds.map((coId) => getCoById(coId)).filter((co) => co !== null);
  return (
    <RuleRow
      itemSize={40}
      items={cos.map((co) => (
        <CoFace coKey={co.key} key={co.key} css={styles.sprite} />
      ))}
      label={label}
      name={label}
    />
  );
}

/** A unit row of the read-back, in the reader's army: banned units, or Lab units and their rule. */
export function UnitRow({
  factionCode,
  isLab = false,
  kinds,
  label,
  name,
}: {
  factionCode: string;
  isLab?: boolean;
  kinds: readonly UnitKind[];
  label?: ReactNode;
  /** The row in words. */
  name: string;
}) {
  const sprite = (kind: UnitKind, isLabeled: boolean) => (
    <span key={kind} className={css(styles.rowUnit)}>
      <UnitSprite
        factionCode={factionCode}
        isLabeled={isLabeled}
        kind={kind}
        css={css.raw(!isLab && styles.spriteBanned)}
      />
      {isLab ? null : <BannedBar isSmall />}
    </span>
  );
  return (
    <RuleRow
      itemSize={32}
      items={kinds.map((kind) => sprite(kind, true))}
      label={label}
      name={name}
      named={
        <ul className={css(styles.named)}>
          {kinds.map((kind) => (
            <li key={kind} className={css(styles.namedItem)}>
              {sprite(kind, false)}
              <span className={css(styles.namedName)}>{unitName(kind)}</span>
            </li>
          ))}
        </ul>
      }
      note={isLab ? LAB_RULE : undefined}
    />
  );
}

/** Whose own bans a unit row holds: the side's tag, and its seats' numbers and crests unless it is all of them. */
export function SeatsLabel({
  factionCodes,
  isWholeSide,
  slots,
  team,
  viewerTeam,
}: {
  factionCodes: readonly string[];
  isWholeSide: boolean;
  slots: readonly number[];
  team: number | null;
  viewerTeam: number | null;
}) {
  return (
    <span className={css(styles.seats)}>
      {team !== null ? <TeamTag isDecorative isMine={team === viewerTeam} team={team} /> : null}
      {isWholeSide
        ? null
        : slots.map((slot) => (
            <span key={slot} className={css({ textStyle: "figure" }, styles.seat)}>
              {slot + 1}
              <FactionLogo factionCode={factionCodes[slot] ?? "os"} isLabelHidden size={14} />
            </span>
          ))}
    </span>
  );
}

/** What a Lab's readout says: the match's Lab units, and whether the reader owns any Lab. */
export interface LabReadout {
  units: readonly UnitKind[];
  ownsLab: boolean;
  factionCode: string;
}

/** Sprites the desktop readout shows before it counts the rest. */
const READOUT_SPRITES = 8;

/**
 * The Lab line of a Lab tile's readout. It follows whether the reader owns
 * any Lab, not who owns this one.
 */
export function LabLine({ lab, css: cssProp }: { lab: LabReadout; css?: SystemStyleObject }) {
  const isOver = lab.units.length > READOUT_SPRITES;
  const shown = isOver ? lab.units.slice(0, READOUT_SPRITES - 1) : lab.units;
  const cells = shown.length + (isOver ? 1 : 0);
  // Balanced rows of at most four: five is three over two.
  const columns = cells <= 4 ? cells : Math.ceil(cells / 2);
  return (
    <div className={css(styles.labLine, cssProp)}>
      <LabTag isLocked={!lab.ownsLab} />
      <span
        className={css(styles.labSprites)}
        style={{ gridTemplateColumns: `repeat(${columns}, 32px)` }}
      >
        {shown.map((kind) => (
          <UnitSprite
            factionCode={lab.factionCode}
            isLabeled
            key={kind}
            kind={kind}
            css={css.raw(!lab.ownsLab && styles.spriteLocked)}
          />
        ))}
        {isOver ? (
          <span className={css({ textStyle: "figure" }, styles.labMore)}>
            +{lab.units.length - shown.length}
          </span>
        ) : null}
      </span>
    </div>
  );
}

/** On a phone, the tile row's key to the Lab units sheet. */
export function LabKey({ lab, onOpen }: { lab: LabReadout; onOpen: () => void }) {
  const [first] = lab.units;
  return (
    <button
      aria-haspopup="dialog"
      aria-label={`Lab units${lab.ownsLab ? "" : `, ${LAB_RULE.toLowerCase()}`}`}
      onClick={onOpen}
      type="button"
      className={css(styles.labKey)}
    >
      <LabTag isLocked={!lab.ownsLab} />
      {first ? (
        <UnitSprite
          factionCode={lab.factionCode}
          kind={first}
          css={css.raw(!lab.ownsLab && styles.spriteLocked)}
        />
      ) : null}
      {lab.units.length > 1 ? (
        <span className={css({ textStyle: "figure" }, styles.labMore)}>
          +{lab.units.length - 1}
        </span>
      ) : null}
    </button>
  );
}

/** The Lab units sheet's body: a plain list to read, never a place to build. */
export function LabUnitsList({ lab }: { lab: LabReadout }) {
  return (
    <div className={css(styles.labList)}>
      {unitGroups.map(({ group, name }) => {
        const entries = unitCatalog.filter(
          (entry) => entry.group === group && lab.units.includes(entry.kind),
        );
        if (entries.length === 0) return null;
        return (
          <Stack aria-label={name} key={group} role="group">
            <span className={css(styles.labGroup)}>{name}</span>
            {entries.map((entry) => (
              <div
                key={entry.kind}
                className={css(styles.labItem, !lab.ownsLab && styles.labItemLocked)}
              >
                <UnitSprite
                  factionCode={lab.factionCode}
                  kind={entry.kind}
                  css={css.raw(!lab.ownsLab && styles.spriteLocked)}
                />
                <span className={css(styles.labName)}>{entry.name}</span>
                <span className={css({ textStyle: "figure" })}>
                  {entry.cost.toLocaleString("en-US")}
                </span>
              </div>
            ))}
          </Stack>
        );
      })}
    </div>
  );
}

const styles = {
  labLine: css.raw({
    display: "flex",
    flexDirection: "column",
    alignItems: "start",
    gap: "2",
    paddingBlock: "2",
    paddingInline: "2",
  }),
  labSprites: css.raw({
    display: "grid",
    alignItems: "center",
    justifyItems: "center",
    gap: "1.5",
  }),

  labMore: css.raw({ color: "text.secondary", fontSize: "13", fontWeight: "650" }),
  spriteLocked: css.raw({ filter: "grayscale(1) opacity(0.55)" }),
  // A 36px box with a 44px target.
  labKey: css.raw({
    position: "relative",
    display: "inline-flex",
    alignItems: "center",
    gap: "1.5",
    flexShrink: "0",
    blockSize: "36px",
    paddingInline: "1.5",
    borderColor: "rule.strong",
    borderStyle: "solid",
    borderWidth: "1px",
    backgroundColor: "sheet",
    color: "text",
    font: "inherit",
    cursor: "pointer",
    overflow: "visible",
    _before: { content: '""', position: "absolute", inset: "-5px -1px" },
  }),
  labList: css.raw({
    flexDirection: "column",
    display: "grid",
    gap: "2",
    paddingBlock: "[12px 20px]",
    paddingInline: "4",
    backgroundColor: "paper",
  }),
  labGroup: css.raw({ color: "text.secondary", fontSize: "13", fontWeight: "700" }),
  labItem: css.raw({ display: "flex", alignItems: "center", gap: "2.5", minBlockSize: "42px" }),
  labItemLocked: css.raw({ color: "text.tertiary" }),
  labName: css.raw({ flexGrow: "1", fontWeight: "650" }),
  sprite: css.raw({ display: "block", flexShrink: "0" }),
  tag: css.raw({
    display: "inline-flex",
    alignItems: "center",
    gap: "[3px]",
    flexShrink: "0",
    blockSize: "20px",
    paddingInline: "1.5",
    backgroundColor: "sheet",
    boxShadow: "inset 0 0 0 1px {colors.rule.strong}",
    color: "text",
    fontSize: "12",
    fontWeight: "750",
    lineHeight: "1",
    whiteSpace: "nowrap",
  }),
  tagLocked: css.raw({
    paddingInlineStart: "[5px]",
    backgroundColor: "paper.well",
    boxShadow: "none",
    color: "text.secondary",
  }),
  tagLock: css.raw({ inlineSize: "12px", blockSize: "12px" }),
  editor: css.raw({ display: "grid" }),
  groups: css.raw({
    flexDirection: "column",
    display: "grid",
    paddingBlock: "[4px 12px]",
    paddingInline: { base: "5", _phone: "4" },
  }),
  group: css.raw({
    flexDirection: "column",
    display: "grid",
    gridTemplateColumns: { base: "76px minmax(0, 1fr)", _phone: "minmax(0, 1fr)" },
    alignItems: "start",
    gap: { base: "3", _phone: "1.5" },
    paddingBlock: "3",
    borderBlockStartColor: "rule",
    borderBlockStartStyle: "solid",
    borderBlockStartWidth: { base: "1px", _firstChild: "0" },
  }),
  key: css.raw({
    borderStyle: "none",
    backgroundColor: { base: "transparent", _hover: "paper", _active: "paper" },
    color: "text",
    font: "inherit",
    outline: { _focusVisible: "2px solid {colors.mark}" },
    outlineOffset: { _focusVisible: "2px" },
    cursor: "pointer",
  }),
  groupKey: css.raw({
    display: "inline-flex",
    flexDirection: { base: "column", _phone: "row" },
    alignItems: "center",
    justifyContent: "center",
    justifySelf: { base: "stretch", _phone: "start" },
    columnGap: "2.5",
    minBlockSize: { base: "64px", _phone: "44px" },
    paddingInline: { base: "0", _phone: "3" },
    boxShadow: "inset 0 0 0 2px {colors.rule.strong}",
    color: { base: "text", _disabled: "text.tertiary" },
    cursor: { base: "pointer", _disabled: "default" },
    fontSize: "12",
    fontWeight: "750",
    lineHeight: "16px",
  }),
  groupName: css.raw({ fontSize: "22", fontStretch: "62%", fontWeight: "820", lineHeight: "26px" }),
  groupHead: css.raw({ paddingBlockStart: { base: "5", _phone: "0" } }),
  cells: css.raw({
    display: { base: "flex", _phone: "grid" },
    flexWrap: "wrap",
    gridTemplateColumns: { _phone: "repeat(4, minmax(0, 1fr))" },
    gap: "1",
    rowGap: "2.5",
  }),
  cell: css.raw({
    position: "relative",
    display: "flex",
    flexDirection: "column",
    alignItems: "center",
    gap: "1",
    inlineSize: { base: "80px", _phone: "auto" },
    minInlineSize: "0",
    paddingBlock: "[12px 6px]",
    paddingInline: "0",
  }),
  cellLocked: css.raw({
    backgroundColor: { base: "transparent", _hover: "transparent", _active: "transparent" },
    cursor: "default",
  }),
  cellListed: css.raw({
    backgroundColor: { base: "mark", _hover: "mark", _active: "mark" },
    color: "mark.on",
  }),
  art: css.raw({
    position: "relative",
    display: "grid",
    placeItems: "center",
    inlineSize: "48px",
    blockSize: "40px",
  }),
  spriteBanned: css.raw({ filter: "grayscale(1)", opacity: "0.7" }),
  bar: css.raw({
    position: "absolute",
    inset: "0",
    margin: "auto",
    inlineSize: "40px",
    blockSize: "40px",
    fill: "[none]",
    stroke: "text",
    strokeWidth: "3",
  }),
  barSmall: css.raw({ inlineSize: "32px", blockSize: "32px" }),
  cellName: css.raw({
    maxInlineSize: "100%",
    overflow: "hidden",
    fontSize: "12.5",
    fontWeight: "700",
    lineHeight: "1.3",
    textOverflow: "ellipsis",
    whiteSpace: "nowrap",
  }),
  cellNameBanned: css.raw({ color: "text.tertiary" }),
  cellMark: css.raw({
    position: "absolute",
    insetBlockStart: "0",
    fontSize: "12",
    fontWeight: "750",
    lineHeight: "20px",
  }),
  // In from the edges on a desk, so two cells' marks do not run together.
  cellLab: css.raw({
    insetInlineStart: { base: "6px", _phone: "0" },
    paddingInline: "1",
    backgroundColor: "ink.950",
  }),
  cellCorner: css.raw({ insetInlineEnd: { base: "6px", _phone: "0" } }),
  cellAll: css.raw({ display: "block", paddingInline: "1", backgroundColor: "ink.950" }),
  labHead: css.raw({
    display: "flex",
    alignItems: "end",
    gap: "3",
    paddingBlock: "[4px 14px]",
    paddingInline: { base: "5", _phone: "4" },
    borderBlockEndColor: "rule",
    borderBlockEndStyle: "solid",
    borderBlockEndWidth: "1px",
  }),
  labRule: css.raw({ paddingBlockEnd: "[5px]", fontSize: "15", fontWeight: "650" }),
  rowUnit: css.raw({ position: "relative", display: "block", flexShrink: "0" }),
  seats: css.raw({ display: "inline-flex", flexWrap: "wrap", alignItems: "center", gap: "1.5" }),
  seat: css.raw({ display: "inline-flex", alignItems: "center", gap: "1" }),
  well: css.raw({
    flexDirection: "column",
    display: "grid",
    gridTemplateColumns: {
      base: "fit-content(40%) minmax(0, 1fr) 40px",
      _phone: "fit-content(40%) minmax(0, 1fr) 36px",
    },
    columnGap: "2.5",
    rowGap: "1",
    paddingBlock: "2",
    paddingInline: "[12px 10px]",
    backgroundColor: "paper",
  }),
  row: css.raw({
    display: "grid",
    gridColumn: "1 / -1",
    gridTemplateColumns: "subgrid",
    alignItems: "center",
    minBlockSize: "40px",
  }),
  rowNoted: css.raw({ paddingBlock: "1" }),
  rowLabel: css.raw({ color: "text.secondary", fontSize: "13.5", fontWeight: "650" }),
  rowBody: css.raw({ display: "grid", gap: "1.5", minInlineSize: "0" }),
  items: css.raw({
    display: "flex",
    alignItems: "center",
    gap: "1.5",
    minInlineSize: "0",
    overflow: "hidden",
  }),
  itemsTight: css.raw({ gap: "1" }),
  itemsOpen: css.raw({ flexWrap: "wrap" }),
  note: css.raw({ color: "text.secondary", fontSize: "13.5", fontWeight: "650" }),
  keyCell: css.raw({ display: "flex", justifyContent: "flex-end" }),
  // On a phone the box stays 36px and its hit area reaches 44px.
  rowKey: css.raw({
    position: "relative",
    display: "inline-grid",
    placeItems: "center",
    inlineSize: { base: "40px", _phone: "36px" },
    blockSize: { base: "32px", _phone: "36px" },
    padding: "0",
    borderColor: "rule.strong",
    borderStyle: "solid",
    borderWidth: "1px",
    backgroundColor: "sheet",
    color: "text",
    fontSize: "13",
    fontWeight: "650",
    cursor: "pointer",
    _before: { content: '""', position: "absolute", inset: { base: "0", _phone: "-4px" } },
  }),
  named: css.raw({
    display: "grid",
    gridColumn: "1 / -1",
    gridTemplateColumns: "repeat(auto-fill, minmax(124px, 1fr))",
    gap: "[2px 10px]",
    margin: "0",
    padding: "0",
    listStyle: "none",
  }),
  namedItem: css.raw({
    display: "flex",
    alignItems: "center",
    gap: "2",
    minBlockSize: "40px",
    minInlineSize: "0",
    fontSize: "14",
    fontWeight: "650",
  }),
  namedName: css.raw({ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }),
};
