import { useRef } from "react";
import { unitSpriteStyle } from "#/components/game_sprites.ts";
import { unitName } from "#/matches/unit_rules.ts";
import type { IdleUnit, UnitKind } from "#/wasm/awbrn_wasm.js";
import { css } from "#styled/css";

/**
 * The units yet to act, one cell for each kind with how many. A press brings
 * the board to one of them, and the next press to the next.
 */
export function IdleUnits({
  factionCode,
  idle,
  onShow,
}: {
  factionCode: string;
  idle: readonly IdleUnit[];
  onShow: (tile: { x: number; y: number }) => void;
}) {
  const shown = useRef(new Map<UnitKind, { x: number; y: number; at: number }>());
  if (idle.length === 0) return null;
  const kinds = Map.groupBy(idle, ({ unit }) => unit);
  return (
    <ul aria-label="Still to act" className={css(styles.tray)}>
      {[...kinds].map(([unit, units]) => (
        <li key={unit}>
          <button
            aria-label={`${unitName(unit)}, ${units.length} to act: show on the board`}
            onClick={() => {
              // One that has acted since leaves its place to the next.
              const last = shown.current.get(unit);
              const listed = units.findIndex(({ x, y }) => x === last?.x && y === last.y);
              const at = last ? (listed < 0 ? last.at : listed + 1) % units.length : 0;
              const next = units[at]!;
              shown.current.set(unit, { x: next.x, y: next.y, at });
              onShow(next);
            }}
            type="button"
            className={css(styles.cell)}
          >
            <span
              style={unitSpriteStyle(unit, factionCode, 2) ?? undefined}
              className={css(styles.sprite)}
            />
            {units.length > 1 ? <b className={css(styles.count)}>×{units.length}</b> : null}
          </button>
        </li>
      ))}
    </ul>
  );
}

const styles = {
  tray: css.raw({
    display: { base: "grid", _flankSide: "none" },
    gridTemplateColumns: "repeat(auto-fill, minmax(36px, 1fr))",
    gap: "0.5",
    // One row of cells, whatever else wants the height.
    minBlockSize: { base: "42px", _coarse: "44px" },
    marginBlock: "[auto 0]",
    marginInline: "[-4px]",
    padding: "0",
    overflowY: "auto",
    listStyle: "none",
  }),
  cell: css.raw({
    position: "relative",
    display: "grid",
    placeItems: "center",
    inlineSize: "100%",
    blockSize: { base: "42px", _coarse: "44px" },
    padding: "0",
    borderStyle: "none",
    backgroundColor: {
      base: "transparent",
      _hover: "[rgb(255 255 255 / 0.13)]",
      _active: "[rgb(255 255 255 / 0.13)]",
    },
    cursor: "pointer",
    outlineColor: "currentColor",
    outlineOffset: "-2px",
    outlineStyle: { base: "none", _focusVisible: "solid" },
    outlineWidth: "2px",
  }),
  sprite: css.raw({ display: "block", marginBlockStart: "[-4px]" }),
  count: css.raw({
    position: "absolute",
    insetBlockEnd: "0",
    insetInlineEnd: "1px",
    paddingBlock: "0.5",
    paddingInline: "1",
    backgroundColor: "ink.900",
    color: "text",
    fontSize: "12",
    fontWeight: "850",
    lineHeight: "1",
  }),
};
