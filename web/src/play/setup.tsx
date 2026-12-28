import { Skeleton } from "#/ui/Skeleton.tsx";
import { useQuery } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { MapPicture } from "#/maps/components/MapPicture.tsx";
import { mapScreenshotSize } from "#/maps/map_screenshot.ts";
import { mapCatalogEntryQueryOptions } from "#/maps/maps.queries.ts";
import { FrontLine, type FrontArmy } from "#/play/FrontLine.tsx";
import { css } from "#styled/css";

/** The parts match setup (a lobby and a ranked pairing) is built from. */
export const setupStyles = {
  grid: css.raw({
    display: "grid",
    gridTemplateColumns: { base: "380px minmax(0, 1fr)", _belowRail: "minmax(0, 1fr)" },
    alignItems: "start",
    gap: { base: "6", _phone: "4" },
  }),
  side: css.raw({
    display: { base: "flex", _phone: "contents" },
    flexDirection: "column",
    gap: "6",
    minInlineSize: "0",
  }),
  // On a phone the side column dissolves, so the picker comes before the map.
  picker: css.raw({ order: { _phone: "2" }, minInlineSize: "0" }),
  after: css.raw({ order: { _phone: "3" } }),
  phoneHidden: css.raw({ display: { base: "flex", _phone: "none" } }),
  dockKey: css.raw({ flexGrow: "1", flexBasis: "0", minBlockSize: "52px" }),
  dockKeyMain: css.raw({ flexGrow: "1.4" }),
  // Ready before a commander is chosen: a secondary key on the paper well,
  // drawn at full strength rather than as a faded filled key.
  waitingKey: css.raw({
    backgroundColor: { base: "paper.well", _hover: "paper.well", _active: "paper.well" },
    borderColor: "rule.strong",
    color: "text.secondary",
    boxShadow: { base: "none", _active: "none" },
    opacity: { _disabled: "1" },
  }),
};

/**
 * The head of a match being set up: its map between the viewer's army and the
 * next one, with the keys at its foot (on a phone the task dock has them).
 */
export function SetupStage({
  back,
  facts,
  far,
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
      <div className={css(styles.bar)}>{back}</div>
      <FrontLine
        call={
          keys || line ? (
            <div className={css(styles.call)}>
              {line ? <div className={css(styles.line)}>{line}</div> : null}
              {keys}
            </div>
          ) : undefined
        }
        far={far}
        isCallFitted={!line}
        // A line alone is said nowhere else on a phone; the keys bring their dock.
        isCallHiddenOnPhone={Boolean(keys)}
        isShort
        map={map ?? null}
        near={near}
        title={title}
      />
      <div className={css(styles.facts)}>{facts}</div>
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
  if (!map) return <Skeleton height={280} />;
  const picture = mapScreenshotSize("full", map.width, map.height);
  // The full picture has one row above the board, for the tall sprites.
  const rows = map.height + 1;
  return (
    <div className={css(styles.well)}>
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
    </div>
  );
}

/** The board's tile cursor, drawn heavier so a 16px tile is found at a glance. */
function TileCursor({ left, top }: { left: string; top: string }) {
  const corners = "M2 10V2h8M22 2h8v8M30 22v8h-8M10 30H2v-8";
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 32 32"
      className={css(styles.cursor)}
      style={{ insetInlineStart: left, insetBlockStart: top }}
    >
      <path d={corners} className={css(styles.cursorEdge)} />
      <path d={corners} className={css(styles.cursorMark)} />
    </svg>
  );
}

const styles = {
  cursor: css.raw({
    position: "absolute",
    inlineSize: "32px",
    blockSize: "32px",
    transform: "translate(-50%, -50%)",
    overflow: "visible",
  }),
  cursorEdge: css.raw({ fill: "[none]", stroke: "ink.950", strokeWidth: "5" }),
  cursorMark: css.raw({ fill: "[none]", stroke: "text", strokeWidth: "3" }),

  bar: css.raw({
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    boxSizing: "border-box",
    "--back-margin": "0",
    minBlockSize: "52px",
    paddingInline: { base: "[max(32px, env(safe-area-inset-left, 0px))]", _phone: "4" },
  }),
  call: css.raw({ alignItems: "center", gap: "3", display: "flex" }),
  line: css.raw({
    display: "flex",
    flexDirection: "column",
    flexGrow: "1",
    minInlineSize: "0",
    fontSize: "17",
    fontWeight: "800",
  }),
  facts: css.raw({
    display: "flex",
    alignItems: "center",
    flexWrap: "wrap",
    columnGap: "3.5",
    paddingBlockStart: "3",
    paddingInline: { base: "[max(32px, env(safe-area-inset-left, 0px))]", _phone: "4" },
    fontSize: { base: "16", _phone: "14" },
    fontWeight: "700",
    lineHeight: "1.3",
  }),
  well: css.raw({
    flexDirection: "column",
    display: "grid",
    placeItems: "center",
    padding: "4",
    overflow: "hidden",
    backgroundColor: "ink.900",
  }),
};
