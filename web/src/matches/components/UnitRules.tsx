/*
 * Unit bans and Lab units: the editors, the read-back rows, and the one mark
 * of the Lab rule.
 */

import { Icon } from "@astryxdesign/core/Icon";
import { HStack, VStack } from "@astryxdesign/core/Stack";
import { Text } from "@astryxdesign/core/Text";
import {
  colorVars,
  focusVars,
  radiusVars,
  spacingVars,
} from "@astryxdesign/core/theme/tokens.stylex";
import * as stylex from "@stylexjs/stylex";
import { useLayoutEffect, useState, type ReactNode } from "react";
import { getCoById } from "#/co_roster.ts";
import { CoFace } from "#/components/CoFace.tsx";
import { FactionLogo } from "#/components/FactionLogo.tsx";
import { terrainSpriteStyle, unitSpriteStyle } from "#/components/game_sprites.ts";
import { awbrnVars } from "#/themes/awbrnTokens.stylex.ts";
import { figureStyles } from "#/ui/Figure.tsx";
import { IconChevronDown, IconChevronUp, IconLock } from "#/ui/icons.tsx";
import { pageLayout } from "#/ui/pageLayout.stylex.ts";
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

/** The rule's one phrase, everywhere it is said. */
export const LAB_RULE = "Needs your own Lab";

/** A unit sprite at 2x, in the reader's army. */
export function UnitSprite({
  factionCode,
  isLabeled = false,
  kind,
  xstyle,
}: {
  factionCode: string;
  /** Named for assistive tech and the pointer; otherwise decorative. */
  isLabeled?: boolean;
  kind: UnitKind;
  xstyle?: stylex.StyleXStyles;
}) {
  return (
    // Raw span: an inline atlas crop, which no Astryx component takes.
    <span
      aria-hidden={isLabeled ? undefined : "true"}
      aria-label={isLabeled ? unitName(kind) : undefined}
      role={isLabeled ? "img" : undefined}
      style={unitSpriteStyle(kind, factionCode, 2) ?? undefined}
      title={isLabeled ? unitName(kind) : undefined}
      {...stylex.props(styles.sprite, xstyle)}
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
      {...stylex.props(styles.tag, isLocked && styles.tagLocked)}
    >
      {isLocked ? <Icon icon={IconLock} size="xsm" xstyle={styles.tagLock} /> : null}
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
    <VStack xstyle={styles.groups}>
      {unitGroups.map(({ group, name }) => {
        const kinds = unitCatalog
          .filter((entry) => entry.group === group)
          .map((entry) => entry.kind);
        return (
          <VStack aria-label={name} key={group} role="group" xstyle={styles.group}>
            {groupKey ? (
              groupKey(name, kinds)
            ) : (
              <b aria-hidden="true" {...stylex.props(styles.groupName, styles.groupHead)}>
                {name}
              </b>
            )}
            <HStack xstyle={styles.cells}>{kinds.map(cell)}</HStack>
          </VStack>
        );
      })}
    </VStack>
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
      {...stylex.props(
        styles.key,
        styles.cell,
        isListed && styles.cellListed,
        isDisabled && styles.cellLocked,
      )}
    >
      <span {...stylex.props(styles.art)}>
        <UnitSprite
          factionCode={factionCode}
          kind={kind}
          xstyle={isBanned && styles.spriteBanned}
        />
        {isBanned ? <BannedBar /> : null}
      </span>
      <Text
        color="inherit"
        type="inherit"
        xstyle={[styles.cellName, isBanned && styles.cellNameBanned]}
      >
        {unitName(kind)}
      </Text>
      {isLab ? (
        <span aria-hidden="true" {...stylex.props(styles.cellMark, styles.cellLab)}>
          Lab
        </span>
      ) : null}
      {corner ? (
        <span aria-hidden="true" {...stylex.props(styles.cellMark, styles.cellCorner)}>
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
    <VStack xstyle={styles.editor}>
      {chips}
      <UnitBoard
        cell={(kind) => {
          const isInherited = inherited.has(kind);
          const isBanned = isInherited || banned.has(kind);
          const mark = isBanned ? undefined : marks.get(kind);
          const isLab = rules.labUnits.includes(kind);
          return (
            <UnitCell
              corner={isInherited ? <span {...stylex.props(styles.cellAll)}>All</span> : mark?.mark}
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
              {...stylex.props(styles.key, styles.groupKey)}
            >
              <b {...stylex.props(styles.groupName)}>{name}</b>
              {word}
            </button>
          );
        }}
      />
    </VStack>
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
    <VStack xstyle={styles.editor}>
      <HStack xstyle={styles.labHead}>
        <span
          aria-hidden="true"
          style={terrainSpriteStyle(LAB_SPRITE_INDEX, 2)}
          {...stylex.props(styles.sprite)}
        />
        <Text color="inherit" type="inherit" xstyle={styles.labRule}>
          {LAB_RULE}
        </Text>
      </HStack>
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
    </VStack>
  );
}

/** A bar through a banned unit; its outline stays readable. */
function BannedBar({ isSmall = false }: { isSmall?: boolean }) {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 40 40"
      {...stylex.props(styles.bar, isSmall && styles.barSmall)}
    >
      <path d="M4 36 36 4" />
    </svg>
  );
}

/** The read-back's well: a Paper grid whose rows share three columns (label, items, the row's key). */
export function RuleWell({ children }: { children: ReactNode }) {
  return <VStack xstyle={styles.well}>{children}</VStack>;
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
      {...stylex.props(styles.rowKey)}
    >
      <Icon icon={IconChevronUp} size="sm" />
    </button>
  ) : hasKey ? (
    <button
      aria-expanded="false"
      aria-label={`${named === undefined ? `Show all ${items.length}` : "Show names"}, ${name}`}
      onClick={() => setIsOpen(true)}
      type="button"
      {...stylex.props(styles.rowKey, more > 0 && figureStyles.figure)}
    >
      {more > 0 ? `+${more}` : <Icon icon={IconChevronDown} size="sm" />}
    </button>
  ) : null;

  return (
    <>
      <HStack xstyle={[styles.row, !isOpen && note !== undefined && styles.rowNoted]}>
        <span aria-label={name} role="img" {...stylex.props(styles.rowLabel)}>
          {label}
        </span>
        <VStack xstyle={styles.rowBody}>
          {isNamedOpen ? (
            note ? (
              <Text color="inherit" type="inherit" xstyle={styles.note}>
                {note}
              </Text>
            ) : null
          ) : (
            <span
              ref={itemsRef}
              {...stylex.props(
                styles.items,
                isOpen && styles.itemsOpen,
                gap === 4 && styles.itemsTight,
              )}
            >
              {isOpen ? items : shown}
            </span>
          )}
          {!isOpen && note ? (
            <Text color="inherit" type="inherit" xstyle={styles.note}>
              {note}
            </Text>
          ) : null}
        </VStack>
        <HStack as="span" xstyle={styles.keyCell}>
          {opener}
        </HStack>
      </HStack>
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
        <CoFace coKey={co.key} key={co.key} xstyle={styles.sprite} />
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
    <span key={kind} {...stylex.props(styles.rowUnit)}>
      <UnitSprite
        factionCode={factionCode}
        isLabeled={isLabeled}
        kind={kind}
        xstyle={!isLab && styles.spriteBanned}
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
        <ul {...stylex.props(styles.named)}>
          {kinds.map((kind) => (
            <li key={kind} {...stylex.props(styles.namedItem)}>
              {sprite(kind, false)}
              <Text color="inherit" type="inherit" xstyle={styles.namedName}>
                {unitName(kind)}
              </Text>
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
    <span {...stylex.props(styles.seats)}>
      {team !== null ? <TeamTag isDecorative isMine={team === viewerTeam} team={team} /> : null}
      {isWholeSide
        ? null
        : slots.map((slot) => (
            <span key={slot} {...stylex.props(figureStyles.figure, styles.seat)}>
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
export function LabLine({ lab, xstyle }: { lab: LabReadout; xstyle?: stylex.StyleXStyles }) {
  const isOver = lab.units.length > READOUT_SPRITES;
  const shown = isOver ? lab.units.slice(0, READOUT_SPRITES - 1) : lab.units;
  const cells = shown.length + (isOver ? 1 : 0);
  // Balanced rows of at most four: five is three over two.
  const columns = cells <= 4 ? cells : Math.ceil(cells / 2);
  return (
    <VStack xstyle={[styles.labLine, xstyle]}>
      <LabTag isLocked={!lab.ownsLab} />
      <span {...stylex.props(styles.labSprites, styles.labColumns(columns))}>
        {shown.map((kind) => (
          <UnitSprite
            factionCode={lab.factionCode}
            isLabeled
            key={kind}
            kind={kind}
            xstyle={!lab.ownsLab && styles.spriteLocked}
          />
        ))}
        {isOver ? (
          <Text color="inherit" type="inherit" xstyle={[figureStyles.figure, styles.labMore]}>
            +{lab.units.length - shown.length}
          </Text>
        ) : null}
      </span>
    </VStack>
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
      {...stylex.props(styles.labKey)}
    >
      <LabTag isLocked={!lab.ownsLab} />
      {first ? (
        <UnitSprite
          factionCode={lab.factionCode}
          kind={first}
          xstyle={!lab.ownsLab && styles.spriteLocked}
        />
      ) : null}
      {lab.units.length > 1 ? (
        <Text color="inherit" type="inherit" xstyle={[figureStyles.figure, styles.labMore]}>
          +{lab.units.length - 1}
        </Text>
      ) : null}
    </button>
  );
}

/** The Lab units sheet's body: a plain list to read, never a place to build. */
export function LabUnitsList({ lab }: { lab: LabReadout }) {
  return (
    <VStack xstyle={styles.labList}>
      {unitGroups.map(({ group, name }) => {
        const entries = unitCatalog.filter(
          (entry) => entry.group === group && lab.units.includes(entry.kind),
        );
        if (entries.length === 0) return null;
        return (
          <VStack aria-label={name} key={group} role="group">
            <Text color="inherit" type="inherit" xstyle={styles.labGroup}>
              {name}
            </Text>
            {entries.map((entry) => (
              <HStack
                key={entry.kind}
                xstyle={[styles.labItem, !lab.ownsLab && styles.labItemLocked]}
              >
                <UnitSprite
                  factionCode={lab.factionCode}
                  kind={entry.kind}
                  xstyle={!lab.ownsLab && styles.spriteLocked}
                />
                <Text color="inherit" type="inherit" xstyle={styles.labName}>
                  {entry.name}
                </Text>
                <Text color="inherit" type="inherit" xstyle={figureStyles.figure}>
                  {entry.cost.toLocaleString("en-US")}
                </Text>
              </HStack>
            ))}
          </VStack>
        );
      })}
    </VStack>
  );
}

const styles = stylex.create({
  labLine: {
    alignItems: "start",
    gap: "8px",
    paddingBlock: spacingVars["--spacing-2"],
    paddingInline: spacingVars["--spacing-2"],
  },
  labSprites: {
    display: "grid",
    alignItems: "center",
    justifyItems: "center",
    gap: "6px",
  },
  labColumns: (columns: number) => ({
    gridTemplateColumns: `repeat(${columns}, 32px)`,
  }),
  labMore: {
    color: colorVars["--color-text-secondary"],
    fontSize: awbrnVars.text13,
    fontWeight: 650,
  },
  spriteLocked: {
    filter: "grayscale(1) opacity(0.55)",
  },
  // A 36px box with a 44px target.
  labKey: {
    position: "relative",
    display: "inline-flex",
    alignItems: "center",
    gap: "6px",
    flexShrink: 0,
    blockSize: "36px",
    paddingInline: "6px",
    borderColor: awbrnVars.ruleStrong,
    borderStyle: "solid",
    borderWidth: "1px",
    backgroundColor: awbrnVars.sheet,
    color: colorVars["--color-text-primary"],
    font: "inherit",
    cursor: "pointer",
    overflow: "visible",
    "::before": {
      content: '""',
      position: "absolute",
      inset: "-5px -1px",
    },
  },
  labList: {
    display: "grid",
    gap: "8px",
    paddingBlock: "12px 20px",
    paddingInline: "16px",
    backgroundColor: awbrnVars.paper,
  },
  labGroup: {
    color: colorVars["--color-text-secondary"],
    fontSize: awbrnVars.text13,
    fontWeight: 700,
  },
  labItem: {
    alignItems: "center",
    gap: "10px",
    minBlockSize: "42px",
  },
  labItemLocked: {
    color: awbrnVars.textTertiary,
  },
  labName: {
    flexGrow: 1,
    fontWeight: 650,
  },
  sprite: {
    display: "block",
    flexShrink: 0,
  },
  tag: {
    display: "inline-flex",
    alignItems: "center",
    gap: "3px",
    flexShrink: 0,
    blockSize: "20px",
    paddingInline: "6px",
    backgroundColor: awbrnVars.sheet,
    boxShadow: `inset 0 0 0 1px ${awbrnVars.ruleStrong}`,
    color: colorVars["--color-text-primary"],
    fontSize: awbrnVars.text12,
    fontWeight: 750,
    lineHeight: 1,
    whiteSpace: "nowrap",
  },
  tagLocked: {
    paddingInlineStart: "5px",
    backgroundColor: awbrnVars.paperWell,
    boxShadow: "none",
    color: colorVars["--color-text-secondary"],
  },
  tagLock: {
    inlineSize: "12px",
    blockSize: "12px",
  },
  editor: {
    display: "grid",
  },
  groups: {
    display: "grid",
    paddingBlock: "4px 12px",
    paddingInline: {
      default: "20px",
      [pageLayout.phoneMedia]: "16px",
    },
  },
  group: {
    display: "grid",
    gridTemplateColumns: {
      default: "76px minmax(0, 1fr)",
      [pageLayout.phoneMedia]: "minmax(0, 1fr)",
    },
    alignItems: "start",
    gap: {
      default: spacingVars["--spacing-3"],
      [pageLayout.phoneMedia]: spacingVars["--spacing-1-5"],
    },
    paddingBlock: "12px",
    borderBlockStartColor: awbrnVars.rule,
    borderBlockStartStyle: "solid",
    borderBlockStartWidth: {
      default: "1px",
      ":first-child": 0,
    },
  },
  key: {
    borderStyle: "none",
    borderRadius: radiusVars["--radius-element"],
    backgroundColor: {
      default: "transparent",
      ":hover": { default: null, [pageLayout.hoverMedia]: awbrnVars.paper },
      ":active": awbrnVars.paper,
    },
    color: colorVars["--color-text-primary"],
    font: "inherit",
    outline: {
      default: null,
      ":focus-visible": `2px solid ${focusVars["--focus-outline-color"]}`,
    },
    outlineOffset: { default: null, ":focus-visible": "2px" },
    cursor: "pointer",
  },
  groupKey: {
    display: "inline-flex",
    flexDirection: { default: "column", [pageLayout.phoneMedia]: "row" },
    alignItems: "center",
    justifyContent: "center",
    justifySelf: { default: "stretch", [pageLayout.phoneMedia]: "start" },
    columnGap: "10px",
    minBlockSize: { default: "64px", [pageLayout.phoneMedia]: "44px" },
    paddingInline: { default: 0, [pageLayout.phoneMedia]: "12px" },
    boxShadow: `inset 0 0 0 2px ${awbrnVars.ruleStrong}`,
    color: { default: colorVars["--color-text-primary"], ":disabled": awbrnVars.textTertiary },
    cursor: { default: "pointer", ":disabled": "default" },
    fontFamily: awbrnVars.fontUi,
    fontSize: awbrnVars.text12,
    fontWeight: 750,
    lineHeight: "16px",
  },
  groupName: {
    fontSize: "22px",
    fontStretch: "62%",
    fontWeight: 820,
    lineHeight: "26px",
  },
  groupHead: {
    paddingBlockStart: { default: "20px", [pageLayout.phoneMedia]: 0 },
  },
  cells: {
    display: {
      default: "flex",
      [pageLayout.phoneMedia]: "grid",
    },
    flexWrap: "wrap",
    gridTemplateColumns: {
      default: null,
      [pageLayout.phoneMedia]: "repeat(4, minmax(0, 1fr))",
    },
    gap: "4px",
    rowGap: "10px",
  },
  cell: {
    position: "relative",
    display: "flex",
    flexDirection: "column",
    alignItems: "center",
    gap: "4px",
    inlineSize: {
      default: "80px",
      [pageLayout.phoneMedia]: "auto",
    },
    minInlineSize: 0,
    paddingBlock: "12px 6px",
    paddingInline: 0,
  },
  cellLocked: {
    backgroundColor: { default: "transparent", ":hover": "transparent" },
    cursor: "default",
  },
  cellListed: {
    backgroundColor: { default: awbrnVars.mark, ":hover": awbrnVars.mark },
    color: awbrnVars.onMark,
  },
  art: {
    position: "relative",
    display: "grid",
    placeItems: "center",
    inlineSize: "48px",
    blockSize: "40px",
  },
  spriteBanned: {
    filter: "grayscale(1)",
    opacity: 0.7,
  },
  bar: {
    position: "absolute",
    inset: 0,
    margin: "auto",
    inlineSize: "40px",
    blockSize: "40px",
    fill: "none",
    stroke: awbrnVars.textOnInkStrong,
    strokeWidth: 3,
  },
  barSmall: {
    inlineSize: "32px",
    blockSize: "32px",
  },
  cellName: {
    maxInlineSize: "100%",
    overflow: "hidden",
    fontSize: awbrnVars.text12_5,
    fontWeight: 700,
    lineHeight: 1.3,
    textOverflow: "ellipsis",
    whiteSpace: "nowrap",
  },
  cellNameBanned: {
    color: awbrnVars.textTertiary,
  },
  cellMark: {
    position: "absolute",
    insetBlockStart: 0,
    fontSize: awbrnVars.text12,
    fontWeight: 750,
    lineHeight: "20px",
  },
  // In from the edges on a desk, so two cells' marks do not run together.
  cellLab: {
    insetInlineStart: { default: "6px", [pageLayout.phoneMedia]: 0 },
    paddingInline: "4px",
    backgroundColor: awbrnVars.ink950,
  },
  cellCorner: {
    insetInlineEnd: { default: "6px", [pageLayout.phoneMedia]: 0 },
  },
  cellAll: {
    display: "block",
    paddingInline: "4px",
    backgroundColor: awbrnVars.ink950,
  },
  labHead: {
    alignItems: "end",
    gap: "12px",
    paddingBlock: "4px 14px",
    paddingInline: { default: "20px", [pageLayout.phoneMedia]: "16px" },
    borderBlockEndColor: awbrnVars.rule,
    borderBlockEndStyle: "solid",
    borderBlockEndWidth: "1px",
  },
  labRule: {
    paddingBlockEnd: "5px",
    fontSize: awbrnVars.text15,
    fontWeight: 650,
  },
  rowUnit: {
    position: "relative",
    display: "block",
    flexShrink: 0,
  },
  seats: {
    display: "inline-flex",
    flexWrap: "wrap",
    alignItems: "center",
    gap: "6px",
  },
  seat: {
    display: "inline-flex",
    alignItems: "center",
    gap: "4px",
  },
  well: {
    display: "grid",
    gridTemplateColumns: {
      default: "fit-content(40%) minmax(0, 1fr) 40px",
      [pageLayout.phoneMedia]: "fit-content(40%) minmax(0, 1fr) 36px",
    },
    columnGap: "10px",
    rowGap: "4px",
    paddingBlock: "8px",
    paddingInline: "12px 10px",
    backgroundColor: awbrnVars.paper,
  },
  row: {
    display: "grid",
    gridColumn: "1 / -1",
    gridTemplateColumns: "subgrid",
    alignItems: "center",
    minBlockSize: "40px",
  },
  rowNoted: {
    paddingBlock: "4px",
  },
  rowLabel: {
    color: colorVars["--color-text-secondary"],
    fontSize: awbrnVars.text13_5,
    fontWeight: 650,
  },
  rowBody: {
    display: "grid",
    gap: "6px",
    minInlineSize: 0,
  },
  items: {
    display: "flex",
    alignItems: "center",
    gap: "6px",
    minInlineSize: 0,
    overflow: "hidden",
  },
  itemsTight: {
    gap: "4px",
  },
  itemsOpen: {
    flexWrap: "wrap",
  },
  note: {
    color: colorVars["--color-text-secondary"],
    fontSize: awbrnVars.text13_5,
    fontWeight: 650,
  },
  keyCell: {
    display: "flex",
    justifyContent: "flex-end",
  },
  // On a phone the box stays 36px and its hit area reaches 44px.
  rowKey: {
    position: "relative",
    display: "inline-grid",
    placeItems: "center",
    inlineSize: {
      default: "40px",
      [pageLayout.phoneMedia]: "36px",
    },
    blockSize: {
      default: "32px",
      [pageLayout.phoneMedia]: "36px",
    },
    padding: 0,
    borderColor: awbrnVars.ruleStrong,
    borderStyle: "solid",
    borderWidth: "1px",
    backgroundColor: awbrnVars.sheet,
    color: colorVars["--color-text-primary"],
    fontSize: awbrnVars.text13,
    fontWeight: 650,
    cursor: "pointer",
    "::before": {
      content: '""',
      position: "absolute",
      inset: {
        default: 0,
        [pageLayout.phoneMedia]: "-4px",
      },
    },
  },
  named: {
    display: "grid",
    gridColumn: "1 / -1",
    gridTemplateColumns: "repeat(auto-fill, minmax(124px, 1fr))",
    gap: "2px 10px",
    margin: 0,
    padding: 0,
    listStyle: "none",
  },
  namedItem: {
    display: "flex",
    alignItems: "center",
    gap: "8px",
    minBlockSize: "40px",
    minInlineSize: 0,
    fontSize: awbrnVars.text14,
    fontWeight: 650,
  },
  namedName: {
    overflow: "hidden",
    textOverflow: "ellipsis",
    whiteSpace: "nowrap",
  },
});
