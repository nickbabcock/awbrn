import { useCanvasCourierSurface } from "#/canvas_courier/index.ts";
import type { GameRunner } from "#/engine/game_runner.ts";
import { css } from "#styled/css";

/** The board's canvas, held off screen so the engine is ready when a board is asked for. */
export function StandbyBoard({ runner }: { runner: GameRunner }) {
  const { canvasContainerRef } = useCanvasCourierSurface({
    host: runner.host,
    canvasClassName: css(styles.canvas) ?? "",
  });
  return <div aria-hidden="true" ref={canvasContainerRef} className={css(styles.standby)} />;
}

const styles = {
  standby: css.raw({
    display: "flex",
    flexDirection: "column",
    position: "fixed",
    insetBlockStart: "0",
    insetInlineStart: "-10000px",
    inlineSize: "960px",
    blockSize: "640px",
    visibility: "hidden",
    pointerEvents: "none",
  }),
  canvas: css.raw({ display: "block", width: "100%", height: "100%" }),
};
