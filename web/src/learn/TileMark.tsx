import { useGameStore } from "#/engine/store.ts";
import { TILE_PX, tileCenterOnCanvas } from "#/matches/components/tile_anchor.ts";
import { css } from "#styled/css";
import type { At } from "./lesson.ts";
import { Wave } from "./Wave.tsx";

/** The player's color, taking the board from the tile the match was won on. */
export function BoardWave({ from, size }: { from: At; size: At }) {
  const view = useGameStore((state) => state.boardView);
  if (view === null) return null;
  const tilePx = TILE_PX * view.scale;
  return (
    <div aria-hidden="true" className={css(styles.layer)}>
      <div
        className={css({ position: "absolute", mixBlendMode: "multiply" })}
        style={{
          left: Math.round(-view.view.x * tilePx),
          top: Math.round(-view.view.y * tilePx),
          width: size[0] * tilePx,
          height: size[1] * tilePx,
        }}
      >
        <Wave from={from} ms={900} size={size} />
      </div>
    </div>
  );
}

/** Four corners round the one tile the lesson points at. */
export function TileMark({ isLoss = false, tile }: { isLoss?: boolean; tile: At }) {
  const view = useGameStore((state) => state.boardView);
  if (view === null) return null;
  const at = tileCenterOnCanvas(view, { x: tile[0], y: tile[1] });
  const size = TILE_PX * view.scale;
  return (
    <div aria-hidden="true" className={css(styles.layer)}>
      <span
        key={`${tile.join()}${isLoss}`}
        className={css(styles.mark)}
        style={{ left: at.x - size / 2, top: at.y - size / 2, width: size, height: size }}
      >
        {CORNERS.map((corner) => (
          <span key={corner} className={css(styles.corner, styles[corner])} />
        ))}
        {isLoss ? <b className={css(styles.word)}>Lost</b> : null}
      </span>
    </div>
  );
}

const CORNERS = ["topLeft", "topRight", "bottomLeft", "bottomRight"] as const;

const styles = {
  layer: css.raw({
    position: "absolute",
    inset: "0",
    overflow: "hidden",
    pointerEvents: "none",
  }),
  mark: css.raw({
    position: "absolute",
    animationName: { base: "closeIn", _reducedMotion: "none" },
    animationDuration: "160ms",
    animationTimingFunction: "[ease-out]",
  }),
  corner: css.raw({
    position: "absolute",
    inlineSize: "34%",
    blockSize: "34%",
    borderColor: "mark",
    borderStyle: "solid",
    borderWidth: "0",
    filter:
      "drop-shadow(1px 0 0 #131118) drop-shadow(-1px 0 0 #131118) drop-shadow(0 1px 0 #131118) drop-shadow(0 -1px 0 #131118)",
  }),
  topLeft: css.raw({
    insetBlockStart: "-4px",
    insetInlineStart: "-4px",
    borderTopWidth: "4px",
    borderLeftWidth: "4px",
  }),
  topRight: css.raw({
    insetBlockStart: "-4px",
    insetInlineEnd: "-4px",
    borderTopWidth: "4px",
    borderRightWidth: "4px",
  }),
  bottomLeft: css.raw({
    insetBlockEnd: "-4px",
    insetInlineStart: "-4px",
    borderBottomWidth: "4px",
    borderLeftWidth: "4px",
  }),
  bottomRight: css.raw({
    insetBlockEnd: "-4px",
    insetInlineEnd: "-4px",
    borderBottomWidth: "4px",
    borderRightWidth: "4px",
  }),
  word: css.raw({
    position: "absolute",
    insetBlockStart: "50%",
    insetInlineStart: "50%",
    transform: "translate(-50%, -50%)",
    paddingInline: "1",
    backgroundColor: "ink.900",
    color: "text",
    fontSize: "13",
    fontWeight: "850",
    lineHeight: "1.4",
  }),
};
