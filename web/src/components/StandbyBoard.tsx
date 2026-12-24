import { Stack } from "@astryxdesign/core/Stack";
import * as stylex from "@stylexjs/stylex";
import { useCanvasCourierSurface } from "#/canvas_courier/index.ts";
import type { GameRunner } from "#/engine/game_runner.ts";

/** The board's canvas, held off screen so the engine is ready when a board is asked for. */
export function StandbyBoard({ runner }: { runner: GameRunner }) {
  const { canvasContainerRef } = useCanvasCourierSurface({
    host: runner.host,
    canvasClassName: stylex.props(styles.canvas).className ?? "",
  });
  return <Stack aria-hidden="true" ref={canvasContainerRef} xstyle={styles.standby} />;
}

const styles = stylex.create({
  standby: {
    position: "fixed",
    insetBlockStart: 0,
    insetInlineStart: "-10000px",
    inlineSize: "960px",
    blockSize: "640px",
    visibility: "hidden",
    pointerEvents: "none",
  },
  canvas: {
    display: "block",
    width: "100%",
    height: "100%",
  },
});
