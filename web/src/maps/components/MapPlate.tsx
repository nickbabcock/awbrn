/**
 * Maps and the grid they are dealt onto.
 *
 * Every map draws at 1x through one window, about its middle, so all tiles are
 * equal and a tile of ground is one size in all of them.
 */

import { Skeleton } from "#/ui/Skeleton.tsx";
import { Tag } from "#/ui/Tag.tsx";
import { Link } from "@tanstack/react-router";
import type { ReactNode } from "react";
import { MapCrop } from "#/maps/components/MapCrop.tsx";
import { MapRankMedal } from "#/maps/components/MapRankMedal.tsx";
import { MAP_TAG_LABELS, type MapCatalogEntry } from "#/maps/schemas.ts";
import { IconCheck } from "#/ui/icons.tsx";
import { css } from "#styled/css";
import { oneLine } from "#/ui/clip.ts";

export function mapFacts(map: MapCatalogEntry): string {
  return `${map.playerCount}P · ${map.width}×${map.height} · ${map.author}`;
}

export function MapCardGrid({ children }: { children: ReactNode }) {
  return <div className={css(styles.grid)}>{children}</div>;
}

export function MapLinkPlate({ map }: { map: MapCatalogEntry }) {
  return (
    <Link params={{ mapId: map.mapId }} to="/maps/$mapId" className={css(styles.card)}>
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
      className={css(styles.card, styles.button, isSelected && styles.selected)}
    >
      <MapCardFace map={map} />
      {isSelected ? (
        <span aria-hidden="true" className={css(styles.picked)}>
          <IconCheck size={16} />
        </span>
      ) : null}
    </button>
  );
}

function MapCardFace({ map }: { map: MapCatalogEntry }) {
  return (
    <>
      <span className={css({ display: "flex" }, styles.well)}>
        <MapCrop map={map} />
      </span>
      <span
        className={css(
          { display: "flex", flexDirection: "column" },
          styles.body,
          map.rank && styles.bodyRanked,
        )}
      >
        {map.rank ? <MapRankMedal rank={map.rank} size="xs" css={styles.pennant} /> : null}
        {/* One line and an ellipsis; the whole name stays in the card's accessible name. */}
        <span className={css(styles.name, oneLine)}>{map.name}</span>
        <span className={css(styles.facts)}>{mapFacts(map)}</span>
        {map.tags.length > 0 ? (
          <span className={css(styles.tags)}>
            {map.tags.map((tag) => (
              <Tag key={tag}>{MAP_TAG_LABELS[tag]}</Tag>
            ))}
          </span>
        ) : null}
      </span>
    </>
  );
}

export function MapLoadingPlate() {
  return (
    <span
      aria-hidden="true"
      className={css({ display: "flex", flexDirection: "column" }, styles.card)}
    >
      <span className={css({ display: "flex", flexDirection: "column" }, styles.well)} />
      <span className={css({ display: "flex", flexDirection: "column" }, styles.body)}>
        <Skeleton height={18} width="60%" />
        <Skeleton height={12} width="45%" />
      </span>
    </span>
  );
}

const styles = {
  grid: css.raw({
    flexDirection: "column",
    display: "grid",
    gridTemplateColumns: "repeat(auto-fill, minmax(min(100%, 270px), 1fr))",
    gap: { base: "[24px 20px]", _phone: "5" },
  }),
  card: css.raw({
    position: "relative",
    display: "grid",
    gridTemplateColumns: "minmax(0, 1fr)",
    minInlineSize: "0",
    color: "text",
    textDecoration: "none",
    outlineColor: "mark",
    outlineOffset: "2px",
    outlineStyle: { base: "none", _focusVisible: "solid" },
    outlineWidth: "2px",
  }),
  button: css.raw({ padding: "0", fontSize: "inherit", textAlign: "start", cursor: "pointer" }),
  selected: css.raw({ boxShadow: "0 0 0 4px {colors.mark}", backgroundColor: "ink.800" }),
  well: css.raw({
    position: "relative",
    blockSize: "240px",
    overflow: "hidden",
    backgroundColor: "ink.800",
  }),
  pennant: css.raw({ gridColumn: "1", gridRow: "1 / span 2" }),
  body: css.raw({
    display: "grid",
    gridTemplateColumns: "minmax(0, 1fr)",
    alignContent: "start",
    columnGap: "2.5",
    minInlineSize: "0",
    paddingBlockStart: "3",
    paddingBlockEnd: "3.5",
  }),
  bodyRanked: css.raw({ gridTemplateColumns: "auto minmax(0, 1fr)" }),
  name: css.raw({ fontSize: "17", fontWeight: "800", lineHeight: "1.25" }),
  facts: css.raw({
    textStyle: "figure",
    color: "text.secondary",
    fontSize: "12.5",
    fontWeight: "500",
    lineHeight: "1.35",
    whiteSpace: "normal",
    overflowWrap: "anywhere",
  }),
  tags: css.raw({
    gridColumn: "1 / -1",
    paddingBlockStart: "2",
    display: "flex",
    flexWrap: "wrap",
    gap: "1.5",
  }),
  picked: css.raw({
    flexDirection: "column",
    position: "absolute",
    insetBlockStart: "{spacing.2.5}",
    insetInlineStart: "{spacing.2.5}",
    zIndex: "2",
    display: "inline-grid",
    placeItems: "center",
    inlineSize: "{spacing.7}",
    blockSize: "{spacing.7}",
    borderRadius: "50%",
    backgroundColor: "mark",
    color: "mark.on",
  }),
};
