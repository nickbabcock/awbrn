import type { ReactNode } from "react";
import { css } from "#styled/css";

/**
 * A picture of a map, drawn at a whole multiple of its own pixels.
 *
 * A browser scaling sprite art by 3.1 gives one source pixel three screen
 * pixels and the next one four, which is the smear this component exists to
 * stop. The picture takes a whole multiple of its own size, and only falls to
 * a part of one when the whole picture is wider than the space it has.
 *
 * The scale is worked out by CSS against the well's width, so the server
 * render and the first paint already draw it, and a resize never waits on a
 * measurement.
 */
export function MapPicture({
  alt,
  maxScale,
  overlay,
  sourceHeight,
  sourceWidth,
  src,
}: {
  alt: string;
  /** The largest whole multiple the picture may take (a map's page opens at 2x). */
  maxScale?: number;
  /** Drawn over the picture, sized to it (marks placed by percent). */
  overlay?: ReactNode;
  /** The picture's own size, which the map's size already states. */
  sourceHeight: number;
  sourceWidth: number;
  src: string;
}) {
  return (
    <div className={css(styles.hugging)}>
      {/* It takes a whole multiple of its own pixels. */}
      <span
        className={css(styles.overlaid)}
        style={{ inlineSize: wholeScaleWidth("100%", sourceWidth, maxScale) }}
      >
        <img
          alt={alt}
          height={sourceHeight}
          src={src}
          width={sourceWidth}
          className={css(styles.picture)}
          style={{ inlineSize: "100%" }}
        />
        {overlay}
      </span>
    </div>
  );
}

/**
 * The width, as CSS, of a picture `sourceWidth` wide drawn at the largest
 * whole multiple that fits `room` (a CSS length), at most `maxScale`.
 *
 * Below one whole multiple the picture is fitted to the room instead: nothing
 * smaller than a whole pixel can be drawn without resampling. A screen that
 * sizes its own columns around the picture (a map's page) asks with the same
 * room, so the column and the picture agree to the pixel.
 */
export function wholeScaleWidth(room: string, sourceWidth: number, maxScale?: number): string {
  const whole = `max(round(down, ${room}, ${sourceWidth}px), min(${room}, ${sourceWidth}px))`;
  return maxScale === undefined ? whole : `min(${maxScale * sourceWidth}px, ${whole})`;
}

const styles = {
  hugging: css.raw({
    alignItems: "center",
    display: "flex",
    justifyContent: "center",
    width: "100%",
  }),
  overlaid: css.raw({ position: "relative", display: "block", flexShrink: "0" }),
  picture: css.raw({
    display: "block",
    flexShrink: "0",
    blockSize: "auto",
    imageRendering: "pixelated",
  }),
};
