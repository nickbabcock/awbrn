import { NumberInput } from "#/ui/NumberInput.tsx";
import { Popover } from "#/ui/Popover.tsx";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { terrainTileStyle } from "#/components/game_sprites.ts";
import {
  MAX_ROSTER,
  MIN_ROSTER,
  rosterOfSize,
  SQUARE_ONLY,
  SYMMETRY_LABELS,
  SYMMETRY_MODES,
} from "#/maps/map_editor.ts";
import { MAP_EDITOR_MAX_SIZE, MAP_EDITOR_MIN_SIZE } from "#/maps/schemas.ts";
import { SymmetryGlyph } from "#/maps/editor/SymmetryGlyph.tsx";
import { Button } from "#/ui/Button.tsx";
import { IconChevronDown, IconMinus, IconPlus, IconWarn } from "#/ui/icons.tsx";
import type { Brush, PaletteCell, ResizeAnchor, Symmetry } from "#/wasm/awbrn_wasm.js";
import { css } from "#styled/css";
import { HStack, Stack } from "#styled/jsx";

export interface ResizeDraft {
  width: number;
  height: number;
  anchor: ResizeAnchor;
}

/** A key on the well's top bar that opens a paper menu with an ink head. */
function MenuKey({
  children,
  label,
  menu,
  onDone,
  title,
  width,
}: {
  children: ReactNode;
  label: string;
  menu: (close: () => void) => ReactNode;
  /** A menu closed by a click hands the keyboard back to the board. */
  onDone: () => void;
  title: string;
  width: number;
}) {
  const [isOpen, setIsOpen] = useState(false);
  const isPointer = useRef(false);
  const handsBack = useRef(false);
  return (
    <Popover
      content={
        <div
          onClickCapture={(event) => {
            isPointer.current = event.detail > 0;
          }}
        >
          <div className={css(styles.menuHead)}>{title}</div>
          {menu(() => {
            handsBack.current = isPointer.current;
            setIsOpen(false);
          })}
        </div>
      }
      isOpen={isOpen}
      label={title}
      onOpenChange={setIsOpen}
      width={width}
      css={styles.menu}
    >
      <button
        aria-label={label}
        // The closing menu returns focus here; a click's close passes it on.
        onFocus={() => {
          if (!handsBack.current) return;
          handsBack.current = false;
          onDone();
        }}
        type="button"
        className={css(styles.key, isOpen && styles.keyOpen)}
      >
        {children}
        <IconChevronDown size={16} className={css(styles.chevron)} />
      </button>
    </Popover>
  );
}

export function SymmetryKey({
  available,
  onChange,
  onDone,
  symmetry,
  unevenGroups,
}: {
  available: readonly Symmetry[];
  onChange: (symmetry: Symmetry) => void;
  onDone: () => void;
  symmetry: Symmetry;
  unevenGroups: number;
}) {
  const isSquare = [...SQUARE_ONLY].every((mode) => available.includes(mode));
  const row = (mode: Symmetry, close: () => void) => {
    const isChosen = mode === symmetry;
    const isOut = !available.includes(mode);
    return (
      <button
        aria-disabled={isOut || undefined}
        aria-pressed={isChosen}
        key={mode}
        onClick={() => {
          if (isOut) return;
          onChange(mode);
          close();
        }}
        type="button"
        className={css(styles.row, isChosen && styles.rowChosen, isOut && styles.rowOut)}
      >
        {isChosen ? <Caret /> : <span />}
        <SymmetryGlyph mode={mode} />
        <span>{SYMMETRY_LABELS[mode]}</span>
      </button>
    );
  };
  const square = SYMMETRY_MODES.filter((mode) => SQUARE_ONLY.has(mode));

  return (
    <MenuKey
      label={`Symmetry: ${SYMMETRY_LABELS[symmetry]}`}
      onDone={onDone}
      menu={(close) => (
        <div className={css(styles.menuBody)}>
          {SYMMETRY_MODES.slice(0, 4).map((mode) => row(mode, close))}
          {isSquare ? (
            square.map((mode) => row(mode, close))
          ) : (
            <div className={css(styles.squareOnly)}>
              {square.map((mode) => row(mode, close))}
              <span className={css(styles.squareOnlyNote)}>Square only</span>
            </div>
          )}
          {row("quad-mirror", close)}
        </div>
      )}
      title="Symmetry"
      width={288}
    >
      <SymmetryGlyph mode={symmetry} size={22} />
      {SYMMETRY_LABELS[symmetry]}
      {unevenGroups > 0 ? (
        <span title="Uneven" className={css(styles.badge)}>
          {unevenGroups}
        </span>
      ) : null}
    </MenuKey>
  );
}

function Caret() {
  return (
    <svg aria-hidden="true" viewBox="0 0 16 16" className={css(styles.caret)}>
      <path d="M5 3l6 5-6 5z" fill="currentColor" />
    </svg>
  );
}

export function ArmiesStepper({
  onChange,
  roster,
}: {
  onChange: (roster: string[]) => void;
  roster: readonly string[];
}) {
  const size = roster.length;
  return (
    <span aria-label="Armies" role="group" className={css(styles.group)}>
      <Button
        icon={<IconMinus />}
        isDisabled={size <= MIN_ROSTER}
        isIconOnly
        label="Fewer armies"
        onClick={() => onChange(rosterOfSize(roster, size - 1))}
        variant="ghost"
        css={styles.groupKey}
      />
      <span className={css(styles.groupFigure)}>{size}P</span>
      <Button
        icon={<IconPlus />}
        isDisabled={size >= MAX_ROSTER}
        isIconOnly
        label="More armies"
        onClick={() => onChange(rosterOfSize(roster, size + 1))}
        variant="ghost"
        css={styles.groupKey}
      />
    </span>
  );
}

const ANCHORS: readonly { anchor: ResizeAnchor; label: string; at: number }[] = [
  { anchor: "top-left", label: "Keep top left", at: 3 },
  { anchor: "center", label: "Keep center", at: 5.5 },
  { anchor: "bottom-right", label: "Keep bottom right", at: 8 },
];

export function SizeKey({
  fillCells,
  height,
  loadedBrush,
  onDone,
  onDraft,
  onFill,
  onResize,
  onSelect,
  symmetry,
  units,
  width,
}: {
  /** The brushes `fill` takes, as the palette draws them. */
  fillCells: readonly PaletteCell[];
  height: number;
  loadedBrush: Brush | null;
  /** The size the menu would resize to, for the board's preview; null when unchanged. */
  onDone: () => void;
  onDraft: (draft: ResizeDraft | null) => void;
  onFill: (terrain: number) => void;
  onResize: (width: number, height: number, anchor: ResizeAnchor) => void;
  onSelect: (brush: Brush) => void;
  symmetry: Symmetry;
  units: number;
  width: number;
}) {
  return (
    <MenuKey
      label="Size and fill"
      onDone={onDone}
      menu={(close) => (
        <SizeMenu
          close={close}
          fillCells={fillCells}
          height={height}
          loadedBrush={loadedBrush}
          onDraft={onDraft}
          onFill={onFill}
          onResize={onResize}
          onSelect={onSelect}
          symmetry={symmetry}
          units={units}
          width={width}
        />
      )}
      title="Size and fill"
      width={300}
    >
      <span className={css(styles.size)}>
        {width} × {height}
      </span>
    </MenuKey>
  );
}

function SizeMenu({
  close,
  fillCells,
  height,
  loadedBrush,
  onDraft,
  onFill,
  onResize,
  onSelect,
  symmetry,
  units,
  width,
}: Omit<Parameters<typeof SizeKey>[0], "onDone"> & { close: () => void }) {
  const [draft, setDraft] = useState<ResizeDraft>({ width, height, anchor: "top-left" });
  const isChanged = draft.width !== width || draft.height !== height;
  const losesSymmetry = isChanged && SQUARE_ONLY.has(symmetry) && draft.width !== draft.height;
  const fill = fillCells.find(
    (cell) =>
      loadedBrush?.kind === "terrain" &&
      cell.brush.kind === "terrain" &&
      cell.brush.terrain === loadedBrush.terrain,
  );

  const change = (next: ResizeDraft) => {
    const clamped = {
      ...next,
      width: Math.min(Math.max(next.width, MAP_EDITOR_MIN_SIZE), MAP_EDITOR_MAX_SIZE),
      height: Math.min(Math.max(next.height, MAP_EDITOR_MIN_SIZE), MAP_EDITOR_MAX_SIZE),
    };
    setDraft(clamped);
    onDraft(clamped.width !== width || clamped.height !== height ? clamped : null);
  };
  // However the menu closes, the preview goes with it.
  useEffect(() => () => onDraft(null), [onDraft]);
  const limits = `${MAP_EDITOR_MIN_SIZE}–${MAP_EDITOR_MAX_SIZE}`;

  return (
    <Stack gap="0">
      <div
        className={css({ display: "flex", flexDirection: "column", gap: "3" }, styles.menuSection)}
      >
        <div className={css(styles.dimensions)}>
          <NumberInput
            label="Width"
            max={MAP_EDITOR_MAX_SIZE}
            min={MAP_EDITOR_MIN_SIZE}
            onChange={(value) => change({ ...draft, width: value })}
            units={limits}
            value={draft.width}
          />
          <span aria-hidden="true" className={css(styles.times)}>
            ×
          </span>
          <NumberInput
            label="Height"
            max={MAP_EDITOR_MAX_SIZE}
            min={MAP_EDITOR_MIN_SIZE}
            onChange={(value) => change({ ...draft, height: value })}
            units={limits}
            value={draft.height}
          />
        </div>
        {isChanged ? (
          <Stack gap="1.5">
            <span className={css(styles.fieldLabel)}>Keep</span>
            <span role="group" aria-label="Keep" className={css(styles.anchors)}>
              {ANCHORS.map(({ anchor, label, at }) => (
                <button
                  aria-label={label}
                  aria-pressed={draft.anchor === anchor}
                  key={anchor}
                  onClick={() => change({ ...draft, anchor })}
                  title={label}
                  type="button"
                  className={css(styles.anchor, draft.anchor === anchor && styles.anchorOn)}
                >
                  <svg aria-hidden="true" height="22" viewBox="0 0 22 22" width="22">
                    <rect
                      fill="none"
                      height="20"
                      rx="2"
                      stroke="currentColor"
                      strokeDasharray="2.5 2"
                      strokeWidth="1.5"
                      width="20"
                      x="1"
                      y="1"
                    />
                    <rect fill="currentColor" height="11" rx="1.5" width="11" x={at} y={at} />
                  </svg>
                </button>
              ))}
            </span>
          </Stack>
        ) : null}
        {losesSymmetry ? (
          <div className={css({ display: "flex", alignItems: "center", gap: "2" }, styles.note)}>
            <SymmetryGlyph mode={symmetry} size={18} />
            {SYMMETRY_LABELS[symmetry]} becomes Free
          </div>
        ) : null}
        <Button
          isDisabled={!isChanged}
          label={`Resize to ${draft.width} × ${draft.height}`}
          onClick={() => {
            onResize(draft.width, draft.height, draft.anchor);
            close();
          }}
          variant="secondary"
          width="100%"
        />
      </div>
      <div
        className={css(
          { display: "flex", flexDirection: "column", gap: "2" },
          styles.menuSection,
          styles.fillSection,
        )}
      >
        {fill ? (
          <>
            <Button
              label={`Fill board with ${fill.name}`}
              onClick={() => {
                if (fill.brush.kind === "terrain") onFill(fill.brush.terrain);
                close();
              }}
              variant="secondary"
              width="100%"
            >
              <HStack align="center" gap="2" as="span">
                Fill board with
                <TileSwatch cell={fill} size={16} />
                {fill.name}
              </HStack>
            </Button>
            {units > 0 ? (
              <div
                className={css({ display: "flex", alignItems: "center", gap: "2" }, styles.note)}
              >
                <IconWarn size={16} />
                Clears all units
              </div>
            ) : null}
          </>
        ) : (
          <>
            <Button isDisabled label="Fill board" variant="secondary" width="100%" />
            <HStack gap="1.5">
              {fillCells.map((cell) => (
                <button
                  aria-label={`Load ${cell.name}`}
                  key={cell.name}
                  onClick={() => onSelect(cell.brush)}
                  title={cell.name}
                  type="button"
                  className={css(styles.fillKey)}
                >
                  <TileSwatch cell={cell} size={24} />
                </button>
              ))}
            </HStack>
          </>
        )}
      </div>
    </Stack>
  );
}

/** A palette cell's tile square, without the art that rises above it. */
export function TileSwatch({ cell, size }: { cell: PaletteCell; size: 16 | 24 }) {
  if (cell.spriteIndex === undefined) return null;
  return (
    <span
      aria-hidden="true"
      style={terrainTileStyle(cell.spriteIndex, size / 16)}
      className={css(styles.swatch)}
    />
  );
}

const styles = {
  key: css.raw({
    display: "inline-flex",
    alignItems: "center",
    flexShrink: "0",
    gap: "2",
    blockSize: "44px",
    paddingInline: "2.5",
    borderStyle: "none",
    backgroundColor: { base: "ink.900", _hover: "ink.850" },
    boxShadow: "inset 0 0 0 1px {colors.ink.700}",
    color: "text",
    cursor: "pointer",
    fontSize: "14.5",
    fontWeight: "650",
    whiteSpace: "nowrap",
  }),
  keyOpen: css.raw({
    backgroundColor: { base: "ink.800", _hover: "ink.800" },
    boxShadow: "inset 0 0 0 1.5px {colors.text.secondary}",
  }),
  chevron: css.raw({ color: "text.secondary" }),
  size: css.raw({ textStyle: "figure", fontSize: "13.5", fontWeight: "600" }),
  badge: css.raw({
    textStyle: "figure",
    display: "inline-grid",
    placeItems: "center",
    minInlineSize: "22px",
    blockSize: "20px",
    paddingInline: "1.5",
    borderRadius: "999px",
    backgroundColor: "warn",
    color: "ink.950",
    fontSize: "11.5",
    fontWeight: "600",
  }),
  group: css.raw({
    display: "inline-flex",
    alignItems: "center",
    flexShrink: "0",
    backgroundColor: "ink.900",
    boxShadow: "inset 0 0 0 1px {colors.ink.700}",
  }),
  groupKey: css.raw({
    inlineSize: "40px",
    minInlineSize: "40px",
    blockSize: { base: "44px", _coarse: "44px" },
    paddingInline: "0",
    color: "text",
  }),
  groupFigure: css.raw({
    textStyle: "figure",
    display: "inline-grid",
    placeItems: "center",
    minInlineSize: "46px",
    blockSize: "44px",
    borderInlineColor: "{colors.ink.700}",
    borderInlineStyle: "solid",
    borderInlineWidth: "1px",
    color: "text",
    fontSize: "13",
    fontWeight: "600",
  }),
  menu: css.raw({ overflow: "hidden", padding: "0" }),
  menuHead: css.raw({
    display: "flex",
    flexDirection: "column",
    paddingBlock: "2.5",
    paddingInline: "3.5",
    backgroundColor: "ink.900",
    color: "text",
    fontSize: "15",
    fontWeight: "700",
  }),
  menuBody: css.raw({ display: "flex", flexDirection: "column", gap: "0", padding: "1.5" }),
  row: css.raw({
    display: "grid",
    gridTemplateColumns: "16px 26px minmax(0, 1fr)",
    alignItems: "center",
    gap: "2.5",
    blockSize: "44px",
    paddingInline: "[6px 10px]",
    borderStyle: "none",
    backgroundColor: { base: "transparent", _hover: "paper.well" },
    color: "text",
    cursor: "pointer",
    fontSize: "15",
    fontWeight: "600",
    textAlign: "start",
  }),
  rowChosen: css.raw({ backgroundColor: { base: "mark.wash", _hover: "mark.wash" } }),
  rowOut: css.raw({
    color: "text.tertiary",
    cursor: "not-allowed",
    backgroundColor: { base: "transparent", _hover: "transparent" },
  }),
  caret: css.raw({ inlineSize: "14px", blockSize: "14px", color: "mark" }),
  squareOnly: css.raw({ display: "flex", flexDirection: "column", position: "relative" }),
  squareOnlyNote: css.raw({
    position: "absolute",
    insetInlineEnd: "8px",
    insetBlock: "8px",
    display: "flex",
    alignItems: "center",
    gap: "2",
    color: "text.tertiary",
    fontSize: "12.5",
    fontWeight: "650",
    pointerEvents: "none",
    _before: {
      content: '""',
      alignSelf: "stretch",
      inlineSize: "7px",
      borderColor: "rule.strong",
      borderStyle: "solid",
      borderWidth: "1.5px 1.5px 1.5px 0",
    },
  }),
  menuSection: css.raw({ padding: "3.5" }),
  fillSection: css.raw({
    borderBlockStartColor: "rule",
    borderBlockStartStyle: "solid",
    borderBlockStartWidth: "1px",
  }),
  dimensions: css.raw({
    flexDirection: "column",
    display: "grid",
    gridTemplateColumns: "1fr 14px 1fr",
    alignItems: "end",
    gap: "1.5",
  }),
  times: css.raw({ paddingBlockEnd: "3", color: "text.tertiary", textAlign: "center" }),
  fieldLabel: css.raw({ color: "text.secondary", fontSize: "13", fontWeight: "650" }),
  anchors: css.raw({
    display: "inline-flex",
    alignSelf: "flex-start",
    gap: "0.5",
    padding: "[3px]",
    backgroundColor: "paper.well",
  }),
  anchor: css.raw({
    display: "grid",
    placeItems: "center",
    inlineSize: "44px",
    blockSize: "38px",
    borderStyle: "none",
    backgroundColor: "transparent",
    color: "text.secondary",
    cursor: "pointer",
  }),
  anchorOn: css.raw({ backgroundColor: "mark", color: "mark.on" }),
  note: css.raw({ color: "warn", fontSize: "13.5", fontWeight: "650" }),
  fillKey: css.raw({
    inlineSize: "24px",
    blockSize: "24px",
    padding: "0",
    overflow: "hidden",
    borderStyle: "none",
    boxShadow: "0 0 0 1px {colors.rule}",
    cursor: "pointer",
  }),
  swatch: css.raw({ display: "block", flexShrink: "0" }),
};
