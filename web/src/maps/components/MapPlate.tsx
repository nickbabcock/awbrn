/**
 * Maps and the grid they are dealt onto.
 *
 * Every map draws at 1x through one window, about its middle, so all tiles are
 * equal and a tile of ground is one size in all of them.
 */

import { Icon } from "@astryxdesign/core/Icon";
import { Skeleton } from "@astryxdesign/core/Skeleton";
import { Token } from "@astryxdesign/core/Token";
import { colorVars, focusVars, spacingVars } from "@astryxdesign/core/theme/tokens.stylex";
import * as stylex from "@stylexjs/stylex";
import { Link } from "@tanstack/react-router";
import { Stack } from "@astryxdesign/core/Stack";
import { Text } from "@astryxdesign/core/Text";
import type { ReactNode } from "react";
import { MapRankMedal } from "#/maps/components/MapRankMedal.tsx";
import { mapScreenshotSize } from "#/maps/map_screenshot.ts";
import { MAP_TAG_LABELS, type MapCatalogEntry } from "#/maps/schemas.ts";
import { awbrnVars } from "#/themes/awbrnTokens.stylex.ts";
import { figureStyles } from "#/ui/Figure.tsx";
import { IconCheck } from "#/ui/icons.tsx";
import { pageLayout } from "#/ui/pageLayout.stylex.ts";

export function mapFacts(map: MapCatalogEntry): string {
  return `${map.playerCount}P · ${map.width}×${map.height} · ${map.author}`;
}

export function MapCardGrid({ children }: { children: ReactNode }) {
  return <Stack xstyle={styles.grid}>{children}</Stack>;
}

export function MapLinkPlate({ map }: { map: MapCatalogEntry }) {
  return (
    <Link params={{ mapId: map.mapId }} to="/maps/$mapId" {...stylex.props(styles.card)}>
      <MapCardFace map={map} />
    </Link>
  );
}

export function MapSelectPlate({
  isSelected,
  map,
  onSelect,
}: {
  isSelected: boolean;
  map: MapCatalogEntry;
  onSelect: (map: MapCatalogEntry) => void;
}) {
  return (
    <button
      aria-pressed={isSelected}
      onClick={() => onSelect(map)}
      type="button"
      {...stylex.props(styles.card, styles.button, isSelected && styles.selected)}
    >
      <MapCardFace map={map} />
      {isSelected ? (
        <Stack aria-hidden="true" as="span" xstyle={styles.picked}>
          <Icon icon={IconCheck} size="sm" />
        </Stack>
      ) : null}
    </button>
  );
}

function MapCardFace({ map }: { map: MapCatalogEntry }) {
  const source = mapScreenshotSize("full", map.width, map.height);
  return (
    <>
      <Stack as="span" direction="horizontal" xstyle={styles.well}>
        {/* The minimap draws at a whole scale, which no Astryx image takes. */}
        <img
          alt=""
          decoding="async"
          height={source.height}
          loading="lazy"
          src={map.screenshot.full}
          width={source.width}
          {...stylex.props(styles.minimap, styles.at(source.width / 2, source.height / 2))}
        />
      </Stack>
      <Stack as="span" xstyle={[styles.body, map.rank && styles.bodyRanked]}>
        {map.rank ? <MapRankMedal rank={map.rank} size="xs" xstyle={styles.pennant} /> : null}
        {/* One line and an ellipsis; the whole name stays in the card's accessible name. */}
        <Text
          color="inherit"
          hasTruncateTooltip={false}
          maxLines={1}
          type="inherit"
          xstyle={styles.name}
        >
          {map.name}
        </Text>
        <Text color="inherit" type="inherit" xstyle={[figureStyles.figure, styles.facts]}>
          {mapFacts(map)}
        </Text>
        {map.tags.length > 0 ? (
          <Stack as="span" direction="horizontal" xstyle={styles.tags}>
            {map.tags.map((tag) => (
              <Token key={tag} label={MAP_TAG_LABELS[tag]} size="sm" />
            ))}
          </Stack>
        ) : null}
      </Stack>
    </>
  );
}

export function MapLoadingPlate({ index }: { index: number }) {
  return (
    <Stack aria-hidden="true" as="span" xstyle={styles.card}>
      <Stack as="span" xstyle={styles.well} />
      <Stack as="span" xstyle={styles.body}>
        <Skeleton height={18} index={index} width="60%" />
        <Skeleton height={12} index={index} width="45%" />
      </Stack>
    </Stack>
  );
}

const styles = stylex.create({
  grid: {
    display: "grid",
    gridTemplateColumns: "repeat(auto-fill, minmax(min(100%, 270px), 1fr))",
    gap: { default: "24px 20px", [pageLayout.phoneMedia]: "20px" },
  },
  card: {
    position: "relative",
    display: "grid",
    gridTemplateColumns: "minmax(0, 1fr)",
    minInlineSize: 0,
    color: awbrnVars.textOnInkStrong,
    textDecoration: "none",
    outlineColor: focusVars["--focus-outline-color"],
    outlineOffset: focusVars["--focus-outline-offset"],
    outlineStyle: {
      default: "none",
      ":focus-visible": focusVars["--focus-outline-style"],
    },
    outlineWidth: focusVars["--focus-outline-width"],
  },
  button: {
    padding: 0,
    fontFamily: "inherit",
    fontSize: "inherit",
    textAlign: "start",
    cursor: "pointer",
  },
  selected: {
    boxShadow: `0 0 0 4px ${awbrnVars.mark}`,
    backgroundColor: awbrnVars.ink800,
  },
  well: {
    position: "relative",
    blockSize: "240px",
    overflow: "hidden",
    backgroundColor: awbrnVars.ink800,
  },
  minimap: {
    position: "absolute",
    maxInlineSize: "none",
    imageRendering: "pixelated",
  },
  at: (halfWidth: number, halfHeight: number) => ({
    left: `calc(round(50%, 1px) - ${halfWidth}px)`,
    top: `calc(round(50%, 1px) - ${halfHeight}px)`,
  }),
  pennant: {
    gridColumn: "1",
    gridRow: "1 / span 2",
  },
  body: {
    display: "grid",
    gridTemplateColumns: "minmax(0, 1fr)",
    alignContent: "start",
    columnGap: "10px",
    minInlineSize: 0,
    paddingBlockStart: spacingVars["--spacing-3"],
    paddingBlockEnd: awbrnVars.spacing3_5,
  },
  bodyRanked: {
    gridTemplateColumns: "auto minmax(0, 1fr)",
  },
  name: {
    fontSize: awbrnVars.text17,
    fontWeight: 800,
    lineHeight: 1.25,
  },
  facts: {
    color: colorVars["--color-text-secondary"],
    fontSize: awbrnVars.text12_5,
    fontWeight: 500,
    lineHeight: 1.35,
    whiteSpace: "normal",
    overflowWrap: "anywhere",
  },
  tags: {
    gridColumn: "1 / -1",
    paddingBlockStart: "8px",
    display: "flex",
    flexWrap: "wrap",
    gap: spacingVars["--spacing-1-5"],
  },
  picked: {
    position: "absolute",
    insetBlockStart: awbrnVars.spacing2_5,
    insetInlineStart: awbrnVars.spacing2_5,
    zIndex: 2,
    display: "inline-grid",
    placeItems: "center",
    inlineSize: spacingVars["--spacing-7"],
    blockSize: spacingVars["--spacing-7"],
    borderRadius: "50%",
    backgroundColor: awbrnVars.mark,
    color: awbrnVars.onMark,
  },
});
