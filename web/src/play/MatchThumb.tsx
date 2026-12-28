import { useQuery } from "@tanstack/react-query";
import { useCallback, useState } from "react";
import { mapCatalogEntryQueryOptions } from "#/maps/maps.queries.ts";
import { mapScreenshotSize } from "#/maps/map_screenshot.ts";
import type { MapCatalogEntry } from "#/maps/schemas.ts";
import { IconMap } from "#/ui/icons.tsx";
import { css } from "#styled/css";

/** Where a minimap stands: on its way, drawn, or failed to arrive. */
type MinimapState = "loading" | "ready" | "failed";

/**
 * Tracks a minimap picture from the first paint. The server renders it as
 * drawn, since minimaps are small cached files usually there by first paint;
 * once React holds the element, the ref reads what the image already knows.
 */
function useMinimapState() {
  const [state, setState] = useState<MinimapState>("ready");
  const ref = useCallback((image: HTMLImageElement | null) => {
    if (!image) return;
    if (!image.complete) setState("loading");
    else setState(image.naturalWidth > 0 ? "ready" : "failed");
  }, []);
  return {
    state,
    imageProps: {
      ref,
      onError: () => setState("failed"),
      onLoad: () => setState("ready"),
    },
  };
}

/**
 * A map as a row's thumbnail: the 1x minimap on ink, cropped to its middle,
 * never resampled. Pass `map` when the screen already holds the catalog
 * entry, so the thumbnail needs no request of its own.
 */
export function MatchThumb({
  isEager = false,
  size,
  ...source
}: {
  isEager?: boolean;
  size: 48 | 64;
} & (
  | { map: MapCatalogEntry; mapId?: never; revision?: never }
  | { map?: never; mapId: string; revision: number }
)) {
  const lookup = useQuery({
    ...mapCatalogEntryQueryOptions(source.mapId ?? "", source.revision ?? 0),
    enabled: source.map === undefined,
  });
  const map = source.map ?? lookup.data;
  const isError = source.map === undefined && lookup.isError;
  const picture = map ? mapScreenshotSize("small", map.width, map.height) : null;
  const { imageProps, state } = useMinimapState();
  const isFailed = isError || state === "failed";

  return (
    <span
      aria-hidden="true"
      className={css(styles.well, state === "ready" && map && styles.inked)}
      style={{ inlineSize: `${size}px`, blockSize: `${size}px` }}
    >
      {isFailed ? (
        <IconMap size={20} className={css(styles.failed)} />
      ) : map && picture ? (
        <img
          alt=""
          decoding="async"
          height={picture.height}
          loading={isEager ? "eager" : "lazy"}
          src={map.screenshot.small}
          width={picture.width}
          {...imageProps}
          className={css(styles.picture, state !== "ready" && styles.pending)}
        />
      ) : null}
    </span>
  );
}

const styles = {
  well: css.raw({
    display: "flex",
    // Flex centering overflows both edges equally, so a map wider than the
    // well shows its middle.
    alignItems: "center",
    justifyContent: "center",
    flexShrink: "0",
    overflow: "hidden",
    backgroundColor: "paper.well",
  }),
  inked: css.raw({ backgroundColor: "ink.900", boxShadow: "inset 0 0 0 1px {colors.ink.700}" }),

  picture: css.raw({
    display: "block",
    flexShrink: "0",
    maxInlineSize: "none",
    imageRendering: "pixelated",
  }),
  pending: css.raw({ visibility: "hidden" }),
  failed: css.raw({ color: "text.tertiary" }),
};
