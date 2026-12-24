import { Skeleton } from "@astryxdesign/core/Skeleton";
import { HStack, VStack } from "@astryxdesign/core/Stack";
import { colorVars, spacingVars } from "@astryxdesign/core/theme/tokens.stylex";
import { useQuery } from "@tanstack/react-query";
import * as stylex from "@stylexjs/stylex";
import type { ReactNode } from "react";
import { MapPicture } from "#/maps/components/MapPicture.tsx";
import { mapScreenshotSize } from "#/maps/map_screenshot.ts";
import { mapCatalogEntryQueryOptions } from "#/maps/maps.queries.ts";
import { FrontLine, type FrontArmy } from "#/play/FrontLine.tsx";
import { awbrnVars } from "#/themes/awbrnTokens.stylex.ts";
import { pageLayout } from "#/ui/pageLayout.stylex.ts";

/** The parts match setup (a lobby and a ranked pairing) is built from. */
export const setupStyles = stylex.create({
  grid: {
    display: "grid",
    gridTemplateColumns: {
      default: "380px minmax(0, 1fr)",
      [pageLayout.belowRailMedia]: "minmax(0, 1fr)",
    },
    alignItems: "start",
    gap: {
      default: spacingVars["--spacing-6"],
      [pageLayout.phoneMedia]: spacingVars["--spacing-4"],
    },
  },
  side: {
    display: {
      default: "flex",
      [pageLayout.phoneMedia]: "contents",
    },
    flexDirection: "column",
    gap: spacingVars["--spacing-6"],
    minInlineSize: 0,
  },
  // On a phone the side column dissolves, so the picker comes before the map.
  picker: {
    order: {
      default: null,
      [pageLayout.phoneMedia]: 2,
    },
    minInlineSize: 0,
  },
  after: {
    order: {
      default: null,
      [pageLayout.phoneMedia]: 3,
    },
  },
  phoneHidden: {
    display: {
      default: null,
      [pageLayout.phoneMedia]: "none",
    },
  },
  pickerBody: {
    display: "grid",
    gap: spacingVars["--spacing-3"],
    paddingBlockStart: spacingVars["--spacing-4"],
  },
  dockKey: {
    flexGrow: 1,
    flexBasis: 0,
    minBlockSize: "52px",
  },
  dockKeyMain: {
    flexGrow: 1.4,
  },
  // Ready before a commander is chosen: a secondary key on the paper well,
  // drawn at full strength rather than as a faded filled key.
  waitingKey: {
    backgroundColor: awbrnVars.paperWell,
    borderColor: awbrnVars.ruleStrong,
    color: colorVars["--color-text-secondary"],
    boxShadow: "none",
    opacity: {
      default: null,
      ":is([aria-disabled='true'])": 1,
    },
  },
});

/**
 * The head of a match being set up: its map between the viewer's army and the
 * next one, with the keys at its foot (on a phone the task dock has them).
 */
export function SetupStage({
  back,
  facts,
  far,
  headingId,
  keys,
  line,
  mapId,
  near,
  revision,
  title,
}: {
  back: ReactNode;
  /** Under the stage, clear of its art: they may take two lines. */
  facts?: ReactNode;
  far?: FrontArmy;
  headingId?: string;
  keys?: ReactNode;
  /** Beside the keys: a clock, or what the match waits for. */
  line?: ReactNode;
  mapId: string;
  near: FrontArmy;
  revision: number;
  title: string;
}) {
  const { data: map } = useQuery(mapCatalogEntryQueryOptions(mapId, revision));
  return (
    <header>
      <HStack align="center" justify="between" xstyle={styles.bar}>
        {back}
      </HStack>
      <FrontLine
        call={
          keys || line ? (
            <HStack align="center" gap={3} xstyle={styles.call}>
              {line ? <VStack xstyle={styles.line}>{line}</VStack> : null}
              {keys}
            </HStack>
          ) : undefined
        }
        far={far}
        headingId={headingId}
        isCallFitted={!line}
        // A line alone is said nowhere else on a phone; the keys bring their dock.
        isCallHiddenOnPhone={Boolean(keys)}
        isShort
        map={map ?? null}
        near={near}
        title={title}
      />
      <HStack align="center" wrap="wrap" xstyle={styles.facts}>
        {facts}
      </HStack>
    </header>
  );
}

/** The whole battlefield at 1x on its ink well. */
export function BattlefieldPicture({
  mapId,
  marked = [],
  revision,
}: {
  mapId: string;
  marked?: readonly number[];
  revision: number;
}) {
  const { data: map } = useQuery(mapCatalogEntryQueryOptions(mapId, revision));
  if (!map) return <Skeleton height={280} radius="none" width="100%" />;
  const picture = mapScreenshotSize("full", map.width, map.height);
  // The full picture has one row above the board, for the tall sprites.
  const rows = map.height + 1;
  return (
    <VStack xstyle={styles.well}>
      <MapPicture
        alt={`The battlefield of ${map.name}, ${map.width} by ${map.height}`}
        maxScale={1}
        overlay={
          marked.length > 0
            ? marked.map((tile) => (
                <TileCursor
                  key={tile}
                  left={`${(((tile % map.width) + 0.5) / map.width) * 100}%`}
                  top={`${((Math.floor(tile / map.width) + 1.5) / rows) * 100}%`}
                />
              ))
            : undefined
        }
        sourceHeight={picture.height}
        sourceWidth={picture.width}
        src={map.screenshot.full}
      />
    </VStack>
  );
}

/** The board's tile cursor, drawn heavier so a 16px tile is found at a glance. */
function TileCursor({ left, top }: { left: string; top: string }) {
  const corners = "M2 10V2h8M22 2h8v8M30 22v8h-8M10 30H2v-8";
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 32 32"
      {...stylex.props(styles.cursor, styles.cursorAt(left, top))}
    >
      <path d={corners} {...stylex.props(styles.cursorEdge)} />
      <path d={corners} {...stylex.props(styles.cursorMark)} />
    </svg>
  );
}

const styles = stylex.create({
  cursor: {
    position: "absolute",
    inlineSize: "32px",
    blockSize: "32px",
    transform: "translate(-50%, -50%)",
    overflow: "visible",
  },
  cursorEdge: {
    fill: "none",
    stroke: awbrnVars.ink950,
    strokeWidth: 5,
  },
  cursorMark: {
    fill: "none",
    stroke: awbrnVars.textOnInkStrong,
    strokeWidth: 3,
  },
  cursorAt: (left: string, top: string) => ({
    insetInlineStart: left,
    insetBlockStart: top,
  }),
  bar: {
    boxSizing: "border-box",
    "--back-margin": 0,
    minBlockSize: "52px",
    paddingInline: {
      default: `max(${pageLayout.gutterDesktop}, ${pageLayout.safeInsetLeft})`,
      [pageLayout.phoneMedia]: pageLayout.gutterPhone,
    },
  },
  call: {
    display: "flex",
  },
  line: {
    flexGrow: 1,
    minInlineSize: 0,
    fontSize: awbrnVars.text17,
    fontWeight: 800,
  },
  facts: {
    columnGap: "14px",
    paddingBlockStart: "12px",
    paddingInline: {
      default: `max(${pageLayout.gutterDesktop}, ${pageLayout.safeInsetLeft})`,
      [pageLayout.phoneMedia]: pageLayout.gutterPhone,
    },
    fontSize: { default: awbrnVars.text16, [pageLayout.phoneMedia]: awbrnVars.text14 },
    fontWeight: 700,
    lineHeight: 1.3,
  },
  well: {
    display: "grid",
    placeItems: "center",
    padding: spacingVars["--spacing-4"],
    overflow: "hidden",
    backgroundColor: awbrnVars.ink900,
  },
});
