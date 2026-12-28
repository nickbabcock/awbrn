import * as stylex from "@stylexjs/stylex";
import { mapScreenshotSize } from "#/maps/map_screenshot.ts";
import type { MapCatalogEntry } from "#/maps/schemas.ts";

/**
 * A map's full picture at a whole scale, about the middle of the nearest positioned box, which
 * crops it. The middle is rounded to a whole pixel, or the art would blur.
 */
export function MapCrop({
  isEager = false,
  map,
  scale = 1,
  xstyle,
}: {
  isEager?: boolean;
  map: MapCatalogEntry;
  scale?: number;
  xstyle?: stylex.StyleXStyles;
}) {
  const picture = mapScreenshotSize("full", map.width, map.height);
  const width = picture.width * scale;
  const height = picture.height * scale;
  return (
    <img
      alt=""
      decoding="async"
      height={height}
      loading={isEager ? "eager" : "lazy"}
      src={map.screenshot.full}
      width={width}
      {...stylex.props(styles.picture, styles.at(width / 2, height / 2), xstyle)}
    />
  );
}

const styles = stylex.create({
  picture: {
    position: "absolute",
    maxInlineSize: "none",
    imageRendering: "pixelated",
  },
  at: (halfWidth: number, halfHeight: number) => ({
    left: `calc(round(50%, 1px) - ${halfWidth}px)`,
    top: `calc(round(50%, 1px) - ${halfHeight}px)`,
  }),
});
