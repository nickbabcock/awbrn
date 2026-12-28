import { Kbd } from "#/ui/Kbd.tsx";
import { Fragment, type ReactNode } from "react";
import { terrainSpriteStyle, unitSpriteStyle } from "#/components/game_sprites.ts";
import { FactionLogo } from "#/components/FactionLogo.tsx";
import { DefenseStars } from "#/maps/editor/DefenseStars.tsx";
import { getFactionByCode } from "#/factions.ts";
import { BRUSH_TABS, brushKey, ERASER_NOTES, type BrushTab } from "#/maps/map_editor.ts";
import { IconErase, IconKeyboard, IconLift } from "#/ui/icons.tsx";
import type { Brush, PaletteCell } from "#/wasm/awbrn_wasm.js";
import { css } from "#styled/css";
import { HStack } from "#styled/jsx";

export function BrushTray({
  cells,
  isKeysOpen,
  loaded,
  onKeysToggle,
  onSelect,
  onStep,
  onTabChange,
  tab,
}: {
  /** The tab's cells, `null` for an empty slot. */
  cells: readonly (PaletteCell | null)[];
  isKeysOpen: boolean;
  /** The loaded brush, with its cell when the palette has one. */
  loaded: { brush: Brush; cell: PaletteCell | null } | null;
  onKeysToggle: (isOpen: boolean) => void;
  onSelect: (brush: Brush) => void;
  onStep: (step: 1 | -1) => void;
  onTabChange: (tab: BrushTab) => void;
  tab: BrushTab;
}) {
  const loadedKey = loaded === null ? null : brushKey(loaded.brush);

  return (
    <section aria-label="Brushes" className={css(styles.sheet)}>
      <div className={css(styles.tabs)}>
        <div aria-label="Brush tab" role="group" className={css(styles.tabList)}>
          {BRUSH_TABS.map((entry) => {
            const isOn = !isKeysOpen && entry.tab === tab;
            return (
              <button
                aria-pressed={isOn}
                key={entry.tab}
                onClick={() => {
                  onKeysToggle(false);
                  onTabChange(entry.tab);
                }}
                type="button"
                className={css(styles.tab, isOn && styles.tabOn)}
              >
                {entry.label}
                <Kbd keys={entry.key} />
              </button>
            );
          })}
        </div>
        <button
          aria-label="Keys"
          aria-pressed={isKeysOpen}
          onClick={() => onKeysToggle(!isKeysOpen)}
          title="Keys · ?"
          type="button"
          className={css(styles.tab, styles.keysTab, isKeysOpen && styles.tabOn)}
        >
          <IconKeyboard size={16} />
          <Kbd keys="?" />
        </button>
      </div>
      {isKeysOpen ? (
        <KeysTable />
      ) : (
        <>
          <BrushWell loaded={loaded} onStep={onStep} />
          <div className={css(styles.grid)}>
            {cells.map((cell, index) =>
              cell === null ? (
                <span key={`gap-${index}`} />
              ) : (
                <BrushCell
                  cell={cell}
                  isOn={brushKey(cell.brush) === loadedKey}
                  key={brushKey(cell.brush)}
                  onSelect={onSelect}
                />
              ),
            )}
          </div>
        </>
      )}
    </section>
  );
}

function BrushCell({
  cell,
  isOn,
  onSelect,
}: {
  cell: PaletteCell;
  isOn: boolean;
  onSelect: (brush: Brush) => void;
}) {
  const kind = cell.brush.kind;
  const isEraser = kind === "erase" || kind === "erase-unit";
  const label = isEraser ? `${cell.name}: ${ERASER_NOTES[kind]}` : cell.name;
  return (
    <button
      aria-label={label}
      aria-pressed={isOn}
      onClick={() => onSelect(cell.brush)}
      title={isEraser ? `${label} · E` : label}
      type="button"
      className={css(styles.cell, isOn && styles.cellOn)}
    >
      <BrushArt brush={cell.brush} cell={cell} isOnInk={isOn} />
      {isEraser ? (
        <Kbd keys="e" css={css.raw(styles.cellCap, isOn && styles.cellCapOnInk)} />
      ) : null}
    </button>
  );
}

function BrushArt({
  brush,
  cell,
  isOnInk,
}: {
  brush: Brush;
  cell: PaletteCell | null;
  isOnInk: boolean;
}) {
  if (brush.kind === "unit") {
    const sprite = unitSpriteStyle(brush.unit, brush.faction, 2);
    return sprite ? <span aria-hidden="true" style={sprite} /> : null;
  }
  if (brush.kind === "erase" || brush.kind === "erase-unit") {
    return brush.kind === "erase" ? (
      <IconErase size={20} className={css(styles.eraser, isOnInk && styles.eraserOnInk)} />
    ) : (
      <IconLift size={20} className={css(styles.eraser, isOnInk && styles.eraserOnInk)} />
    );
  }
  if (cell?.spriteIndex === undefined) return null;
  return (
    <span aria-hidden="true" className={css(styles.tile)}>
      <span style={terrainSpriteStyle(cell.spriteIndex, 2)} className={css(styles.tileCell)} />
    </span>
  );
}

function BrushWell({
  loaded,
  onStep,
}: {
  loaded: { brush: Brush; cell: PaletteCell | null } | null;
  onStep: (step: 1 | -1) => void;
}) {
  const brush = loaded?.brush ?? null;
  const faction =
    brush?.kind === "unit" || brush?.kind === "property" ? (brush.faction ?? null) : null;
  let note: ReactNode = null;
  if (brush?.kind === "erase" || brush?.kind === "erase-unit") note = ERASER_NOTES[brush.kind];
  else if (faction !== null) {
    note = (
      <>
        <FactionLogo factionCode={faction} isLabelHidden size={14} />
        {getFactionByCode(faction)?.displayName ?? faction}
      </>
    );
  } else if (brush?.kind === "property") note = "Neutral";
  else if (loaded?.cell) note = <DefenseStars count={loaded.cell.defense} />;

  return (
    <div className={css(styles.well)}>
      <button
        aria-label="Previous brush"
        onClick={() => onStep(-1)}
        title="Previous brush · ["
        type="button"
        className={css(styles.step)}
      >
        <Kbd keys="[" />
      </button>
      <span className={css(styles.wellArt)}>
        {brush ? <BrushArt brush={brush} cell={loaded?.cell ?? null} isOnInk /> : null}
      </span>
      <div className={css(styles.wellName)}>
        <span className={css(styles.wellTitle)}>{loaded?.cell?.name ?? ""}</span>
        <span className={css(styles.wellNote)}>{note}</span>
      </div>
      <button
        aria-label="Next brush"
        onClick={() => onStep(1)}
        title="Next brush · ]"
        type="button"
        className={css(styles.step)}
      >
        <Kbd keys="]" />
      </button>
    </div>
  );
}

/** One binding per row; caps joined with `+`, mouse inputs as words, alternatives with `or`. */
type KeyRow = readonly [readonly (string | readonly string[])[], string];

const KEY_GROUPS: readonly (readonly KeyRow[])[] = [
  [
    [[["1"], ["2"], ["3"]], "Brush tab"],
    [[["["], ["]"]], "Step brush"],
    [[["e"]], "Eraser"],
    [[["shift", "1"], "–", ["8"]], "Army"],
  ],
  [
    [[["alt"], "+ click"], "Pick up"],
    [[["alt", "shift"], "+ click"], "Pick up ground"],
    [[["space"], "+ drag"], "Pan"],
    [[["="], ["−"], "or wheel"], "Zoom in, out"],
    [[["n"]], "Next to fix"],
    [[["shift", "n"]], "Previous to fix"],
  ],
  [
    [[["mod", "z"]], "Undo"],
    [[["mod", "shift", "z"], "or", ["mod", "y"]], "Redo"],
    [[["?"], "or Esc"], "Keys, back"],
  ],
];

function KeysTable() {
  return (
    <dl aria-label="Keys" className={css(styles.keys)}>
      {KEY_GROUPS.map((group, index) => (
        <div key={group[0]?.[1]} className={css(styles.keysGroup, index > 0 && styles.keysRule)}>
          {group.map(([keys, does]) => (
            <Fragment key={does}>
              <dt className={css(styles.keysKeys)}>
                {keys.map((part, at) =>
                  typeof part === "string" ? (
                    <span key={at}>{part}</span>
                  ) : (
                    <Combo key={at} keys={part} />
                  ),
                )}
              </dt>
              <dd className={css(styles.keysDoes)}>{does}</dd>
            </Fragment>
          ))}
        </div>
      ))}
    </dl>
  );
}

function Combo({ keys }: { keys: readonly string[] }) {
  return (
    <HStack align="center" gap="0.5" as="span">
      {keys.map((key, index) => (
        <Fragment key={key}>
          {index > 0 ? <span>+</span> : null}
          {/* Kbd capitalizes a key it has no name for; Space reads like Shift and Ctrl. */}
          <Kbd keys={key} />
        </Fragment>
      ))}
    </HStack>
  );
}

const styles = {
  sheet: css.raw({
    display: "grid",
    gridTemplateRows: "auto auto minmax(0, 1fr)",
    flexShrink: "0.01",
    minBlockSize: "0",
    overflow: "hidden",
    backgroundColor: "sheet",
    boxShadow: "0 0 0 1px {colors.rule}",
  }),
  tabs: css.raw({
    display: "flex",
    gap: "0.5",
    paddingInline: "2",
    borderBlockEndColor: "rule",
    borderBlockEndStyle: "solid",
    borderBlockEndWidth: "1px",
  }),
  tab: css.raw({
    position: "relative",
    display: "inline-flex",
    alignItems: "center",
    gap: "2",
    blockSize: { base: "44px", _short: "40px" },
    paddingInline: "2",
    borderStyle: "none",
    backgroundColor: "transparent",
    color: { base: "text.secondary", _hover: "text" },
    cursor: "pointer",
    fontSize: "15",
    fontWeight: "600",
  }),
  tabOn: css.raw({
    color: { base: "text", _hover: "text" },
    fontWeight: "700",
    _after: {
      content: '""',
      position: "absolute",
      insetInline: "6px",
      insetBlockEnd: "-1px",
      blockSize: "3px",
      backgroundColor: "mark",
    },
  }),
  tabList: css.raw({ display: "flex", gap: "0.5" }),
  keysTab: css.raw({ marginInlineStart: "auto", gap: "1.5" }),
  well: css.raw({
    flexDirection: "column",
    display: "grid",
    gridTemplateColumns: {
      base: "30px 52px minmax(0, 1fr) 30px",
      _short: "30px 44px minmax(0, 1fr) 30px",
    },
    alignItems: "center",
    gap: "2.5",
    paddingBlock: { base: "[8px 6px]", _short: "[6px 4px]" },
    paddingInline: "3",
  }),
  step: css.raw({
    display: "grid",
    placeItems: "center",
    inlineSize: "30px",
    blockSize: "44px",
    padding: "0",
    borderStyle: "none",
    backgroundColor: "transparent",
    cursor: "pointer",
  }),
  wellArt: css.raw({
    display: "grid",
    placeItems: "end center",
    inlineSize: { base: "52px", _short: "44px" },
    blockSize: { base: "56px", _short: "44px" },
    paddingBlockEnd: { base: "1.5", _short: "0.5" },
    overflow: "hidden",
    backgroundColor: "ink.950",
  }),
  wellName: css.raw({ display: "flex", flexDirection: "column", minInlineSize: "0" }),
  wellTitle: css.raw({
    color: "text",
    fontSize: { base: "17", _short: "16" },
    fontWeight: "700",
    lineHeight: "1.2",
  }),
  wellNote: css.raw({
    display: "flex",
    alignItems: "center",
    gap: "1.5",
    minBlockSize: "16px",
    marginBlockStart: "1",
    color: "text.secondary",
    fontSize: "13",
    fontWeight: "600",
  }),
  grid: css.raw({
    display: "grid",
    gridTemplateColumns: "repeat(7, 42px)",
    alignContent: "start",
    gap: { base: "[5px 6px]", _short: "[4px 6px]" },
    paddingBlock: { base: "[2px 12px]", _short: "[2px 8px]" },
    paddingInline: "3",
    overflowY: "auto",
    scrollbarWidth: "thin",
    scrollbarColor: "{colors.rule.strong} transparent",
  }),
  cell: css.raw({
    position: "relative",
    display: "grid",
    placeItems: "end center",
    inlineSize: "42px",
    blockSize: { base: "47px", _short: "40px" },
    padding: "0",
    paddingBlockEnd: { base: "1", _short: "0.5" },
    overflow: "hidden",
    borderStyle: "none",
    backgroundColor: { base: "paper.well", _hover: "mark.wash" },
    cursor: "pointer",
  }),
  cellOn: css.raw({
    overflow: "visible",
    backgroundColor: { base: "mark", _hover: "mark" },
    boxShadow: "0 0 0 2px {colors.sheet}, 0 0 0 4px {colors.mark}",
  }),
  cellCap: css.raw({
    position: "absolute",
    insetBlockStart: "3px",
    insetInlineEnd: "3px",
    "& kbd": { minInlineSize: "16px", blockSize: "16px", fontSize: "11" },
  }),
  tile: css.raw({
    display: "flex",
    alignItems: "flex-end",
    inlineSize: "32px",
    blockSize: "40px",
    overflow: "hidden",
  }),
  tileCell: css.raw({ flexShrink: "0" }),
  eraser: css.raw({ marginBlockEnd: { base: "1.5", _short: "0" }, color: "text" }),
  eraserOnInk: css.raw({ color: "text" }),
  keys: css.raw({
    display: "grid",
    gridTemplateColumns: "auto 1fr",
    alignContent: "start",
    columnGap: "3.5",
    margin: "0",
    paddingBlock: "[10px 12px]",
    paddingInline: "4",
    overflowY: "auto",
  }),
  keysKeys: css.raw({
    display: "flex",
    alignItems: "center",
    justifyContent: "flex-end",
    gap: "[3px]",
    blockSize: { base: "22px", _short: "21px" },
    color: "text.secondary",
    fontSize: "12.5",
    fontWeight: "600",
  }),
  keysDoes: css.raw({
    display: "flex",
    alignItems: "center",
    margin: "0",
    color: "text",
    fontSize: "14",
    fontWeight: "600",
  }),
  keysGroup: css.raw({ display: "grid", gridColumn: "1 / -1", gridTemplateColumns: "subgrid" }),
  keysRule: css.raw({
    marginBlockStart: "1",
    paddingBlockStart: "1",
    borderBlockStartColor: "rule",
    borderBlockStartStyle: "solid",
    borderBlockStartWidth: "1px",
  }),
  cellCapOnInk: css.raw({
    "& kbd": { borderColor: "ink.600", backgroundColor: "sheet", color: "text.secondary" },
  }),
};
