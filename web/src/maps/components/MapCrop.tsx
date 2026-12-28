import { mapScreenshotSize } from "#/maps/map_screenshot.ts";
import type { MapCatalogEntry } from "#/maps/schemas.ts";
import { css } from "#styled/css";
import type { SystemStyleObject } from "#styled/types";

/**
 * A map's full picture at a whole scale, about the middle of the nearest positioned box, which
 * crops it. The middle is rounded to a whole pixel, or the art would blur.
 */
export function MapCrop({
  isEager = false,
  map,
  scale = 1,
  css: cssProp,
}: {
  isEager?: boolean;
  map: MapCatalogEntry;
  scale?: number;
  css?: SystemStyleObject;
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
      className={css(styles.picture, cssProp)}
      style={{
        left: `calc(round(50%, 1px) - ${width / 2}px)`,
        top: `calc(round(50%, 1px) - ${height / 2}px)`,
      }}
    />
  );
}

const styles = {
  picture: css.raw({ position: "absolute", maxInlineSize: "none", imageRendering: "pixelated" }),
};
