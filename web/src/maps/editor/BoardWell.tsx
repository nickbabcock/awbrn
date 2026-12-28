import { useState, type ReactNode, type Ref } from "react";
import { terrainTileStyle, unitSpriteStyle } from "#/components/game_sprites.ts";
import type { GameRunner } from "#/engine/game_runner.ts";
import { useGameStore } from "#/engine/store.ts";
import { resizeKept, tileList } from "#/maps/map_editor.ts";
import {
  ArmiesStepper,
  SizeKey,
  SymmetryKey,
  type ResizeDraft,
} from "#/maps/editor/SetupMenus.tsx";
import { DefenseStars } from "#/maps/editor/DefenseStars.tsx";
import { BoardKeys } from "#/matches/components/BoardControls.tsx";
import { TILE_PX } from "#/matches/components/tile_anchor.ts";
import type {
  Brush,
  EditorStateChanged,
  PaletteCell,
  ResizeAnchor,
  Symmetry,
} from "#/wasm/awbrn_wasm.js";
import { css } from "#styled/css";

export function BoardWell({
  canvasContainerRef,
  fillCells,
  notice,
  onFill,
  onMenuDone,
  onResize,
  onRoster,
  onSelect,
  onSymmetry,
  runner,
  state,
  surfaceRef,
}: {
  canvasContainerRef: Ref<HTMLDivElement>;
  fillCells: readonly PaletteCell[];
  /** Said above the board. */
  notice: ReactNode;
  onFill: (terrain: number) => void;
  /** A setup menu closed by a click. */
  onMenuDone: () => void;
  onResize: (width: number, height: number, anchor: ResizeAnchor) => void;
  onRoster: (roster: string[]) => void;
  onSelect: (brush: Brush) => void;
  onSymmetry: (symmetry: Symmetry) => void;
  runner: GameRunner;
  state: EditorStateChanged | null;
  surfaceRef: Ref<HTMLDivElement>;
}) {
  const [draft, setDraft] = useState<ResizeDraft | null>(null);

  return (
    <section aria-label="Board" className={css(styles.well)}>
      <div className={css(styles.bar)}>
        {state ? (
          <>
            <SymmetryKey
              available={state.availableSymmetries}
              onDone={onMenuDone}
              onChange={onSymmetry}
              symmetry={state.symmetry}
              unevenGroups={state.unevenGroups.length}
            />
            <ArmiesStepper onChange={onRoster} roster={state.roster} />
            <SizeKey
              fillCells={fillCells}
              onDone={onMenuDone}
              height={state.height}
              loadedBrush={state.brush}
              onDraft={setDraft}
              onFill={onFill}
              onResize={onResize}
              onSelect={onSelect}
              symmetry={state.symmetry}
              units={state.units}
              width={state.width}
            />
          </>
        ) : null}
        <TileLine state={state} />
        <BoardKeys runner={runner} />
      </div>
      <div className={css(styles.table)}>
        {notice}
        <div ref={surfaceRef} className={css(styles.surface)}>
          <div ref={canvasContainerRef} className={css(styles.canvasHost)} />
          {state && draft ? <ResizePreview draft={draft} state={state} /> : null}
        </div>
      </div>
    </section>
  );
}

function useTileRect() {
  const bv = useGameStore((store) => store.boardView);
  if (bv === null) return null;
  const tile = TILE_PX * bv.scale;
  return (x0: number, y0: number, x1: number, y1: number) => ({
    left: (x0 - bv.view.x) * tile,
    top: (y0 - bv.view.y) * tile,
    width: (x1 - x0) * tile,
    height: (y1 - y0) * tile,
  });
}

/** What a resize drops, dimmed, and what it keeps, dashed. */
function ResizePreview({ draft, state }: { draft: ResizeDraft; state: EditorStateChanged }) {
  const rect = useTileRect();
  if (rect === null) return null;
  const kept = resizeKept(state, draft, draft.anchor);
  const { width, height } = state;
  const dropped = [
    rect(0, 0, width, kept.y0),
    rect(0, kept.y1, width, height),
    rect(0, kept.y0, kept.x0, kept.y1),
    rect(kept.x1, kept.y0, width, kept.y1),
  ].filter((part) => part.width > 0 && part.height > 0);

  return (
    <>
      {dropped.map((part) => (
        <span
          aria-hidden="true"
          key={`${part.left}:${part.top}`}
          style={part}
          className={css(styles.dropped)}
        />
      ))}
      <span
        aria-hidden="true"
        style={rect(kept.x0, kept.y0, kept.x1, kept.y1)}
        className={css(styles.kept)}
      />
    </>
  );
}

/** The hovered tile, and what it is uneven against. */
function TileLine({ state }: { state: EditorStateChanged | null }) {
  const hovered = useGameStore((store) => store.hoveredTile);
  const group =
    hovered === null
      ? undefined
      : state?.unevenGroups.find((tiles) =>
          tiles.some((t) => t.x === hovered.x && t.y === hovered.y),
        );
  const others = group?.filter((t) => t.x !== hovered?.x || t.y !== hovered?.y) ?? [];

  return (
    <div className={css(styles.line)}>
      {hovered ? (
        <>
          <span
            aria-hidden="true"
            style={terrainTileStyle(hovered.terrainSpriteIndex)}
            className={css(styles.art)}
          />
          <span>{hovered.terrainName}</span>
          <DefenseStars count={hovered.defenseStars} />
          <span className={css({ textStyle: "figure" }, styles.figure)}>
            {hovered.x}, {hovered.y}
          </span>
        </>
      ) : null}
      {hovered?.unit ? (
        <>
          <span aria-hidden="true" className={css(styles.rule)} />
          <span
            aria-hidden="true"
            style={unitSpriteStyle(hovered.unit.unit, hovered.unit.factionCode) ?? undefined}
          />
          <span>{hovered.unit.name}</span>
          <span className={css({ textStyle: "figure" }, styles.figure)}>
            {hovered.unit.health ?? 10}
          </span>
        </>
      ) : null}
      {others.length > 0 ? (
        <>
          <span aria-hidden="true" className={css(styles.rule)} />
          <span className={css(styles.uneven)}>
            Uneven
            <span className={css({ textStyle: "figure" }, styles.figure)}>
              vs {tileList(others)}
            </span>
          </span>
        </>
      ) : null}
    </div>
  );
}

const styles = {
  well: css.raw({
    display: "grid",
    gridTemplateRows: "56px minmax(0, 1fr)",
    minInlineSize: "0",
    minBlockSize: "0",
    overflow: "hidden",
    backgroundColor: "ink.950",
  }),
  bar: css.raw({
    display: "flex",
    alignItems: "center",
    gap: "2",
    paddingInline: "2",
    backgroundColor: "ink.900",
  }),
  table: css.raw({ display: "flex", flexDirection: "column", minBlockSize: "0" }),
  // Clipped to its box: the resize preview's bands and outline are laid on
  // the map, which may run past the canvas.
  surface: css.raw({
    display: "flex",
    flexDirection: "column",
    position: "relative",
    flexGrow: "1",
    minBlockSize: "0",
    clipPath: "inset(0)",
  }),
  canvasHost: css.raw({
    display: "flex",
    flexDirection: "column",
    inlineSize: "100%",
    blockSize: "100%",
  }),
  dropped: css.raw({
    position: "absolute",
    backgroundColor: "[color-mix(in srgb, {colors.ink.950} 84%, transparent)]",
    pointerEvents: "none",
  }),
  kept: css.raw({
    position: "absolute",
    outline: "2px dashed #ffffff",
    outlineOffset: "-1px",
    pointerEvents: "none",
  }),
  line: css.raw({
    display: "flex",
    alignItems: "center",
    gap: "2",
    flexGrow: "1",
    flexBasis: "0",
    minInlineSize: "0",
    paddingInline: "3",
    overflow: "hidden",
    color: "text.body",
    fontSize: "14",
    fontWeight: "650",
    whiteSpace: "nowrap",
  }),
  art: css.raw({ flexShrink: "0" }),
  figure: css.raw({ color: "text.secondary" }),
  rule: css.raw({ inlineSize: "1px", blockSize: "22px", backgroundColor: "ink.700" }),
  uneven: css.raw({ display: "flex", alignItems: "center", gap: "2", color: "warn" }),
};
