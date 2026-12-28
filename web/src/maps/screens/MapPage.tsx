import { Skeleton } from "#/ui/Skeleton.tsx";
import { Tag } from "#/ui/Tag.tsx";
import { useQuery } from "@tanstack/react-query";
import { useActor } from "#/auth/useActor.ts";
import { MapCurationPanel, MapTagsKey } from "#/maps/components/MapCurationPanel.tsx";
import { MapJudgmentRecord } from "#/maps/components/MapJudgmentRecord.tsx";
import { MapPicture, wholeScaleWidth } from "#/maps/components/MapPicture.tsx";
import { mapFacts } from "#/maps/components/MapPlate.tsx";
import { mapEditGrant } from "#/maps/map_authz.ts";
import { MapRankMedal } from "#/maps/components/MapRankMedal.tsx";
import { mapScreenshotSize } from "#/maps/map_screenshot.ts";
import { mapQueryOptions } from "#/maps/maps.queries.ts";
import { MAP_TAG_LABELS, type MapCatalogEntry } from "#/maps/schemas.ts";
import { RouterButton } from "#/ui/links.tsx";
import { BackLink } from "#/ui/BackKey.tsx";
import { Banner } from "#/ui/Banner.tsx";
import { EmptySheet } from "#/ui/EmptySheet.tsx";
import { Page } from "#/ui/Page.tsx";
import { css } from "#styled/css";
import { twoLines } from "#/ui/clip.ts";

const COLUMN_GAP = 32;
/** The rail's own width, and the narrowest it gives way to for a 2x board. */
const RAIL_WIDTH = 460;
const RAIL_MIN_WIDTH = 392;

export function MapPage({ mapId }: { mapId: string }) {
  const actor = useActor();
  const mapQuery = useQuery(mapQueryOptions(mapId));
  const map = mapQuery.data;

  return (
    <Page>
      {/* The back link sits on the content at its own 8px, not the page's 24px. */}
      <div className={css(styles.flow)}>
        <BackLink label="Maps" to="/maps" />

        {mapQuery.isPending ? <DetailSkeleton /> : null}

        {mapQuery.isError ? (
          <Banner onRetry={() => mapQuery.refetch()} title="Map failed to load" />
        ) : null}

        {map === null ? <EmptySheet headingLevel={2} title="No such map" /> : null}

        {map ? (
          <div
            className={css({ display: "flex", flexDirection: "column" }, styles.grid)}
            style={{ gridTemplateColumns: columnsFor(map) }}
          >
            <div className={css({ display: "flex" }, styles.head)}>
              <div
                className={css(
                  { display: "flex", flexDirection: "column", gap: "2" },
                  styles.titleBlock,
                )}
              >
                <h1 className={css(twoLines)}>{map.name}</h1>
                <p className={css(styles.facts)}>{facts(map)}</p>
                <div className={css(styles.tags)}>
                  {map.tags.map((tag) => (
                    <Tag key={tag}>{MAP_TAG_LABELS[tag]}</Tag>
                  ))}
                  <MapTagsKey actor={actor} map={map} />
                </div>
              </div>
              <MapRankMedal isUnrankedShown rank={map.rank} size="lg" css={styles.medal} />
            </div>

            <div className={css(styles.cta)}>
              {map.hiddenAt !== null ? (
                <Banner
                  description="Only staff see this page. Matches already on this map keep playing."
                  status="warning"
                  title="Hidden from the catalog"
                />
              ) : null}
              {map.playerCount >= 2 && map.hiddenAt === null ? (
                <RouterButton
                  label="New match"
                  search={{ map: map.mapId }}
                  size="lg"
                  to="/matches/new"
                  variant="primary"
                  width="100%"
                />
              ) : null}
              {/* The editor is desktop only. */}
              {mapEditGrant(map, actor) !== null ? (
                <RouterButton
                  label="Edit map"
                  params={{ mapId: map.mapId }}
                  to="/maps/$mapId/edit"
                  variant="secondary"
                  width="100%"
                  css={{ display: { base: "inline-flex", _phone: "none" } }}
                />
              ) : (
                <RouterButton
                  label="Fork map"
                  search={{ from: map.mapId }}
                  to="/maps/new"
                  variant="secondary"
                  width="100%"
                  css={{ display: { base: "inline-flex", _phone: "none" } }}
                />
              )}
            </div>

            <MapBoard map={map} />

            <div className={css(styles.curation)}>
              <MapCurationPanel actor={actor} map={map} />
            </div>
            <div className={css(styles.record)}>
              <MapJudgmentRecord actor={actor} map={map} />
            </div>
          </div>
        ) : null}
      </div>
    </Page>
  );
}

/** Once a map has been edited, the line names the revision its rank names. */
function facts(map: MapCatalogEntry): string {
  const parts = [mapFacts(map)];
  if (map.origin) parts.push(`AWBW ${map.origin.sourceMapId}`);
  if (map.revision > 1) parts.push(`Rev ${map.revision}`);
  return parts.join(" · ");
}

/**
 * The board's width, as CSS, in a space `space` wide: the map at the largest
 * whole scale up to 2x that fits.
 */
function boardWidth(map: MapCatalogEntry, space: string): string {
  const picture = mapScreenshotSize("full", map.width, map.height);
  return wholeScaleWidth(space, picture.width, 2);
}

/**
 * The board asks for its map at 2x with the rail at its narrowest, so a map a
 * little wider than usual still draws at 2x. The rail then takes what is left
 * up to its full width, and any width beyond that opens between the two, so
 * the medal and the key stand in the same place on every map.
 */
function columnsFor(map: MapCatalogEntry): string {
  const board = boardWidth(map, `100% - ${COLUMN_GAP + RAIL_MIN_WIDTH}px`);
  return `${board} clamp(${RAIL_MIN_WIDTH}px, 100% - ${COLUMN_GAP}px - ${board}, ${RAIL_WIDTH}px)`;
}

function MapBoard({ map }: { map: MapCatalogEntry }) {
  const picture = mapScreenshotSize("full", map.width, map.height);
  return (
    <section
      aria-label={`The battlefield of ${map.name}`}
      className={css({ display: "flex", flexDirection: "column" }, styles.board, styles.boardWidth)}
      style={{ "--width": boardWidth(map, "100%") }}
    >
      <MapPicture
        alt={`The battlefield of ${map.name}`}
        maxScale={2}
        sourceHeight={picture.height}
        sourceWidth={picture.width}
        src={map.screenshot.full}
      />
    </section>
  );
}

function DetailSkeleton() {
  return (
    <div
      className={css({ display: "flex", flexDirection: "column" }, styles.grid)}
      style={{ gridTemplateColumns: `minmax(0, 1fr) ${RAIL_WIDTH}px` }}
    >
      <div className={css({ display: "flex", flexDirection: "column" }, styles.head)}>
        <div
          className={css({ display: "flex", flexDirection: "column", gap: "2" }, styles.titleBlock)}
        >
          <Skeleton height={48} width="70%" />
          <Skeleton height={14} width="55%" />
        </div>
      </div>
      <div
        className={css(
          { display: "flex", flexDirection: "column" },
          styles.board,
          styles.boardLoading,
        )}
      />
    </div>
  );
}

const styles = {
  flow: css.raw({ display: "block" }),
  // Desktop: the board spans the right column's rows, and a last 1fr row
  // takes whatever height the board has beyond them, so the right column's
  // sheets keep their 24px gaps.
  grid: css.raw({
    display: { base: "grid", _belowRail: "flex" },
    flexDirection: "column",
    // Below the rail breakpoint an empty sheet slot leaves no gap.
    gridTemplateAreas: '"board head" "board cta" "board curation" "board record" "board ."',
    gridTemplateRows: "auto auto auto auto 1fr",
    columnGap: "8",
    // Width the two columns leave goes between them (see `columnsFor`).
    justifyContent: { base: "space-between", _belowRail: "normal" },
    rowGap: { base: "6", _phone: "4" },
    alignItems: { base: "start", _belowRail: "stretch" },
  }),

  // The title block takes the row and the pennant is pinned to its end, so
  // a short title leaves the space before the pennant and a long one wraps
  // instead of pushing the pennant along. An unranked map's title
  // keeps the whole row.
  head: css.raw({
    gridArea: "head",
    display: "flex",
    alignItems: "flex-start",
    justifyContent: "space-between",
    gap: "4",
    minInlineSize: "0",
  }),
  titleBlock: css.raw({
    display: "grid",
    flexGrow: "1",
    flexShrink: "1",
    flexBasis: "0",
    minInlineSize: "0",
  }),
  medal: css.raw({ marginInlineStart: "auto" }),
  facts: css.raw({
    textStyle: "figure",
    margin: "0",
    color: "text.secondary",
    fontSize: "13",
    whiteSpace: "normal",
    overflowWrap: "anywhere",
  }),
  tags: css.raw({
    flexWrap: "wrap",
    // A map with no tags and no Edit tags key leaves no gap behind.
    display: { base: "flex", _empty: "none" },
    alignItems: "center",
    gap: "1.5",
  }),
  cta: css.raw({ display: "flex", flexDirection: "column", gap: "2", gridArea: "cta" }),
  curation: css.raw({
    display: "flex",
    flexDirection: "column",
    gridArea: "curation",
    minInlineSize: "0",
    _empty: { display: "none" },
  }),
  record: css.raw({
    display: "flex",
    flexDirection: "column",
    gridArea: "record",
    minInlineSize: "0",
    _empty: { display: "none" },
  }),
  board: css.raw({
    gridArea: "board",
    display: "grid",
    placeItems: "center",
    // Between a phone and the rail breakpoint the table is centered on its
    // own width; on a phone it runs edge to edge.
    alignSelf: { base: "start", _tablet: "center", _phone: "stretch" },
    minInlineSize: "0",
    marginInline: { base: "0", _phone: "[calc(16px * -1)]" },
    overflow: "hidden",
  }),
  boardWidth: css.raw({ inlineSize: { base: "var(--width)", _phone: "auto" } }),
  boardLoading: css.raw({
    alignSelf: { base: "stretch", _tablet: "stretch", _phone: "stretch" },
    minBlockSize: "480px",
  }),
};
