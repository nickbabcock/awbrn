import * as stylex from "@stylexjs/stylex";
import { VStack } from "@astryxdesign/core/Stack";
import { useRef } from "react";
import { unitSpriteStyle } from "#/components/game_sprites.ts";
import { flankSize } from "#/matches/components/flank.stylex.ts";
import { unitName } from "#/matches/unit_rules.ts";
import { awbrnVars } from "#/themes/awbrnTokens.stylex.ts";
import { pageLayout } from "#/ui/pageLayout.stylex.ts";
import type { IdleUnit, UnitKind } from "#/wasm/awbrn_wasm.js";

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
  const shown = useRef(new Map<UnitKind, number>());
  if (idle.length === 0) return null;
  const kinds = Map.groupBy(idle, ({ unit }) => unit);
  return (
    <VStack gap={1} xstyle={styles.block}>
      <h2 {...stylex.props(styles.title)}>Still to act</h2>
      <ul {...stylex.props(styles.tray)}>
        {[...kinds].map(([unit, units]) => (
          <li key={unit}>
            <button
              aria-label={`${unitName(unit)}, ${units.length} to act: show on the board`}
              onClick={() => {
                const next = ((shown.current.get(unit) ?? -1) + 1) % units.length;
                shown.current.set(unit, next);
                onShow(units[next]!);
              }}
              type="button"
              {...stylex.props(styles.cell)}
            >
              {/* Raw span: an inline atlas crop, which no Astryx component takes. */}
              <span
                style={unitSpriteStyle(unit, factionCode, 2) ?? undefined}
                {...stylex.props(styles.sprite)}
              />
              {units.length > 1 ? <b {...stylex.props(styles.count)}>{units.length}</b> : null}
            </button>
          </li>
        ))}
      </ul>
    </VStack>
  );
}

const styles = stylex.create({
  block: {
    display: { default: "flex", [flankSize.side]: "none" },
    minBlockSize: 0,
    marginBlockStart: "auto",
  },
  title: {
    margin: 0,
    fontSize: { default: "13px", [flankSize.wide]: "16px" },
    fontStretch: "100%",
    fontWeight: 800,
    letterSpacing: 0,
    lineHeight: 1.2,
  },
  tray: {
    display: "grid",
    gridTemplateColumns: "repeat(auto-fill, minmax(36px, 1fr))",
    gap: "2px",
    minBlockSize: 0,
    margin: 0,
    marginInline: "-4px",
    padding: 0,
    overflowY: "auto",
    listStyle: "none",
  },
  cell: {
    position: "relative",
    display: "grid",
    placeItems: "center",
    inlineSize: "100%",
    blockSize: { default: "42px", [pageLayout.coarseMedia]: "44px" },
    padding: 0,
    borderStyle: "none",
    backgroundColor: {
      default: "transparent",
      ":hover": { default: null, [pageLayout.hoverMedia]: "rgb(255 255 255 / 0.13)" },
      ":active": "rgb(255 255 255 / 0.13)",
    },
    cursor: "pointer",
    outlineColor: "currentColor",
    outlineOffset: "-2px",
    outlineStyle: { default: "none", ":focus-visible": "solid" },
    outlineWidth: "2px",
  },
  sprite: {
    display: "block",
    marginBlockStart: "-4px",
  },
  count: {
    position: "absolute",
    insetBlockEnd: 0,
    insetInlineEnd: "1px",
    paddingBlock: "2px",
    paddingInline: "4px",
    backgroundColor: awbrnVars.ink900,
    color: awbrnVars.textOnInkStrong,
    fontSize: "12px",
    fontWeight: 850,
    lineHeight: 1,
  },
});
