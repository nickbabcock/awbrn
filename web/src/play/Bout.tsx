import { useQuery } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { CoArt } from "#/components/CoArt.tsx";
import { CoFace } from "#/components/CoFace.tsx";
import { getCoFullArt } from "#/components/co_full_art.ts";
import { FactionLogo } from "#/components/FactionLogo.tsx";
import { mapCatalogEntryQueryOptions } from "#/maps/maps.queries.ts";
import { MapCrop } from "#/maps/components/MapCrop.tsx";
import { mapScreenshotSize } from "#/maps/map_screenshot.ts";
import type { MapCatalogEntry } from "#/maps/schemas.ts";
import type { MyMatchSummary } from "#/matches/schemas.ts";
import { armyWords, type FrontArmy } from "#/play/FrontLine.tsx";
import { matchKeyLabel, rowTitle, type MatchRowData } from "#/play/match_rows.ts";
import { isClockLow, timeLeftFigure, timeLeftLabel } from "#/play/terms.ts";
import { useTable } from "#/play/useTable.ts";
import { RouterButton } from "#/ui/links.tsx";
import { quietKey } from "#/ui/quietKey.ts";
import { TimeLeft } from "#/ui/TimeLeft.tsx";
import { css } from "#styled/css";
import { HStack, VisuallyHidden } from "#styled/jsx";

/** One of the viewer's matches as a tile. */
export function MatchBout({
  isAboveFold = false,
  isKeyPrimary = false,
  now,
  row,
}: {
  isAboveFold?: boolean;
  /** The one filled key on the screen. */
  isKeyPrimary?: boolean;
  now: number;
  row: MatchRowData;
}) {
  const { match } = row;
  const table = useTable(match);
  const title = rowTitle(row);
  const name = table.far?.name || (match.phase === "pending" ? "Ranked match" : title);
  return (
    <Bout
      action={
        <RouterButton
          label={matchKeyLabel(row)}
          params={{ matchId: match.matchId }}
          to="/matches/$matchId"
          variant={isKeyPrimary ? "primary" : "secondary"}
          css={css.raw(isKeyPrimary ? null : quietKey.outline)}
        />
      }
      army={table.far ?? table.near}
      clock={<MatchClock now={now} row={row} />}
      // Nobody faces the viewer yet: the picture is only their own commander.
      isArmyNamed={table.far !== null}
      isAboveFold={isAboveFold}
      isTheirs={!row.isOwed}
      map={match}
      name={name}
      note={
        match.phase === "lobby" || match.phase === "draft" ? (
          <Seats taken={match.participantCount} total={match.maxPlayers} />
        ) : name === title ? null : (
          title
        )
      }
      others={table.others}
    />
  );
}

/** The time left in a turn, or to confirm a ranked match. */
export function MatchClock({
  now,
  row,
  size = "tile",
}: {
  now: number;
  row: MatchRowData;
  size?: "tile" | "stage";
}) {
  if (row.deadlineAt === null) return null;
  const remaining = row.deadlineAt - now;
  const isLow =
    row.isOwed && row.match.phase === "active" && isClockLow(remaining, row.match.settings.clock);
  return (
    <TimeLeft
      label={timeLeftLabel(remaining)}
      note={row.isOwed && row.match.phase === "pending" && remaining > 0 ? "to confirm" : undefined}
      size={size}
      tone={isLow ? "urgent" : row.isOwed ? "default" : "theirs"}
      value={timeLeftFigure(remaining)}
    />
  );
}

/** A lobby's seats: filled ones taken, outlined ones open. */
export function Seats({ taken, total }: { taken: number; total: number }) {
  return (
    <span aria-label={`${taken} of ${total} seats taken`} role="img" className={css(styles.seats)}>
      {Array.from({ length: total }, (_, index) => (
        <span key={index} className={css(styles.seat, index < taken && styles.seatTaken)} />
      ))}
    </span>
  );
}

/**
 * One table as a tile: its map with an army's ground coming in from the
 * corner, on the army's dark color.
 */
export function Bout({
  action,
  army,
  clock,
  isAboveFold = false,
  isTheirs = false,
  isArmyNamed = true,
  map: source,
  name,
  note,
  others = [],
}: {
  action?: ReactNode;
  /** Null leaves the map to itself. */
  army: FrontArmy | null;
  clock?: ReactNode;
  isAboveFold?: boolean;
  /** Nothing waits on the viewer: the picture steps back. */
  isTheirs?: boolean;
  /** False where the army is only a picture and stands for nobody. */
  isArmyNamed?: boolean;
  map: MapCatalogEntry | Pick<MyMatchSummary, "mapId" | "mapRevision"> | null;
  name: ReactNode;
  note?: ReactNode;
  others?: readonly FrontArmy[];
}) {
  const held = source !== null && "screenshot" in source ? source : null;
  const wanted = source !== null && "mapRevision" in source ? source : null;
  const { data } = useQuery({
    ...mapCatalogEntryQueryOptions(wanted?.mapId ?? "", wanted?.mapRevision ?? 0),
    enabled: wanted !== null,
  });
  const map = held ?? data;
  const code = army?.factionCode ?? null;
  return (
    <article
      data-army={code ?? undefined}
      className={css(styles.bout, { backgroundColor: { base: "army.wash", _noArmy: "ink.700" } })}
    >
      <span aria-hidden="true" className={css(styles.picture)}>
        {map ? (
          <MapCrop
            isEager={isAboveFold}
            map={map}
            // Wide enough for a tile two to a row.
            scale={Math.max(
              2,
              Math.ceil(620 / mapScreenshotSize("full", map.width, map.height).width),
            )}
            css={css.raw(isTheirs && styles.mapQuiet)}
          />
        ) : null}
        {army ? (
          <>
            <span
              data-army={code ?? undefined}
              className={css(styles.corner, {
                backgroundColor: { base: "army.accent", _noArmy: "ink.200" },
              })}
            />
            <span
              className={css(styles.stand, { color: { base: "army.on", _noArmy: "ink.900" } })}
              data-army={code ?? undefined}
            >
              {getCoFullArt(army.coKey) ? (
                <CoArt coKey={army.coKey} facing="left" x="0px" y={12} />
              ) : code ? (
                <span className={css(styles.crest)}>
                  <FactionLogo factionCode={code} isLabelHidden size={28} />
                </span>
              ) : (
                <b className={css(styles.unknown)}>?</b>
              )}
            </span>
          </>
        ) : null}
      </span>
      <div className={css(styles.text)}>
        <div className={css(styles.words)}>
          <HStack align="center" justify="space-between" gap="2" as="span">
            <h2 className={css(styles.name)}>
              {name}
              {army && isArmyNamed ? <VisuallyHidden>{armyWords(army)}</VisuallyHidden> : null}
            </h2>
            <Others armies={others} />
          </HStack>
          {note ? <span className={css(styles.note)}>{note}</span> : null}
        </div>
        <div className={css(styles.foot)}>
          <span>{clock}</span>
          {action}
        </div>
      </div>
    </article>
  );
}

/** The rest of a crowded table, by face. */
export function Others({ armies }: { armies: readonly FrontArmy[] }) {
  if (armies.length === 0) return null;
  return (
    <span className={css(styles.others)}>
      {armies.map((army) => (
        <CoFace coKey={army.coKey} factionCode={army.factionCode} key={army.factionCode} />
      ))}
    </span>
  );
}

/** The tiles of a screen, edge to edge. */
export const boutGrid = {
  grid: css.raw({
    display: "grid",
    gridTemplateColumns: {
      base: "repeat(auto-fill, minmax(340px, 1fr))",
      _phone: "minmax(0, 1fr)",
    },
    gap: "[3px]",
  }),
};

const styles = {
  bout: css.raw({
    display: "flex",
    flexDirection: "column",
    minInlineSize: "0",
    minBlockSize: "300px",
    overflow: "hidden",
    color: "text",
  }),
  picture: css.raw({
    flexDirection: "column",
    position: "relative",
    display: "block",
    flexShrink: "0",
    blockSize: "148px",
    overflow: "hidden",
  }),
  mapQuiet: css.raw({ filter: "grayscale(0.65) brightness(0.62)" }),
  corner: css.raw({
    display: "flex",
    flexDirection: "column",
    position: "absolute",
    insetInlineEnd: "0",
    insetBlockEnd: "0",
    inlineSize: "176px",
    blockSize: "148px",
    clipPath:
      "polygon(18.2% 100%, 18.2% 78.4%, 0 78.4%, 0 56.8%, 36.4% 56.8%, 36.4% 35.2%, 18.2% 35.2%, 18.2% 13.6%, 54.5% 13.6%, 54.5% 0, 100% 0, 100% 100%)",
  }),
  stand: css.raw({
    display: "flex",
    flexDirection: "column",
    position: "absolute",
    insetInlineEnd: "64px",
    insetBlockStart: "0",
    inlineSize: "0",
    blockSize: "0",
  }),
  unknown: css.raw({
    position: "absolute",
    insetBlockStart: "10px",
    transform: "translateX(-50%)",
    fontSize: "[120px]",
    fontStretch: "125%",
    fontWeight: "900",
    lineHeight: "1",
  }),
  crest: css.raw({
    display: "flex",
    flexDirection: "column",
    position: "absolute",
    insetBlockStart: "58px",
    transform: "translateX(-50%)",
  }),
  text: css.raw({
    display: "flex",
    flexDirection: "column",
    flexGrow: "1",
    justifyContent: "space-between",
    gap: "3",
    padding: "[14px 16px 16px]",
  }),
  words: css.raw({ display: "flex", flexDirection: "column", gap: "1", minInlineSize: "0" }),
  name: css.raw({
    minInlineSize: "0",
    overflow: "hidden",
    color: "inherit",
    fontSize: "24",
    fontStretch: "118%",
    fontWeight: "900",
    letterSpacing: "-0.02em",
    lineHeight: "1.15",
    textOverflow: "ellipsis",
    whiteSpace: "nowrap",
  }),
  note: css.raw({
    minBlockSize: "20px",
    overflow: "hidden",
    color: "text.body",
    fontSize: "14.5",
    fontWeight: "600",
    lineHeight: "1.35",
    textOverflow: "ellipsis",
    whiteSpace: "nowrap",
  }),
  foot: css.raw({
    alignItems: "flex-end",
    justifyContent: "space-between",
    // The clock gives way before the key does.
    display: "grid",
    gridTemplateColumns: "minmax(0, 1fr) auto",
    gap: "3",
    minBlockSize: "44px",
  }),
  others: css.raw({ display: "flex", gap: "0.5", flexShrink: "0" }),
  seats: css.raw({ gap: "1", display: "inline-flex", verticalAlign: "middle" }),
  seat: css.raw({
    display: "flex",
    flexDirection: "column",
    inlineSize: "14px",
    blockSize: "14px",
    boxShadow: "inset 0 0 0 2px currentColor",
  }),
  seatTaken: css.raw({ backgroundColor: "currentColor" }),
};
