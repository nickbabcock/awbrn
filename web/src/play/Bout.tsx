import { Heading } from "@astryxdesign/core/Heading";
import { HStack, Stack, VStack } from "@astryxdesign/core/Stack";
import { VisuallyHidden } from "@astryxdesign/core/VisuallyHidden";
import { useQuery } from "@tanstack/react-query";
import * as stylex from "@stylexjs/stylex";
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
import { awbrnVars } from "#/themes/awbrnTokens.stylex.ts";
import { RouterButton } from "#/ui/astryx-links.tsx";
import { factionColorVar } from "#/ui/faction_colors.ts";
import { pageLayout } from "#/ui/pageLayout.stylex.ts";
import { quietKey } from "#/ui/quietKey.ts";
import { TimeLeft } from "#/ui/TimeLeft.tsx";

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
          xstyle={isKeyPrimary ? null : quietKey.outline}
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
    <HStack
      as="span"
      aria-label={`${taken} of ${total} seats taken`}
      gap={1}
      role="img"
      xstyle={styles.seats}
    >
      {Array.from({ length: total }, (_, index) => (
        <Stack as="span" key={index} xstyle={[styles.seat, index < taken && styles.seatTaken]} />
      ))}
    </HStack>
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
      {...stylex.props(
        styles.bout,
        styles.ground(code ? factionColorVar(code, "wash") : awbrnVars.ink700),
      )}
    >
      <Stack aria-hidden="true" as="span" xstyle={styles.picture}>
        {map ? (
          <MapCrop
            isEager={isAboveFold}
            map={map}
            // Wide enough for a tile two to a row.
            scale={Math.max(
              2,
              Math.ceil(620 / mapScreenshotSize("full", map.width, map.height).width),
            )}
            xstyle={isTheirs && styles.mapQuiet}
          />
        ) : null}
        {army ? (
          <>
            <Stack
              as="span"
              xstyle={[
                styles.corner,
                styles.ground(code ? factionColorVar(code, "accent") : awbrnVars.ink200),
              ]}
            />
            <Stack as="span" xstyle={[styles.stand, styles.ink(code)]}>
              {getCoFullArt(army.coKey) ? (
                <CoArt coKey={army.coKey} facing="left" x="0px" y={12} />
              ) : code ? (
                <Stack as="span" xstyle={styles.crest}>
                  <FactionLogo factionCode={code} isLabelHidden size={28} />
                </Stack>
              ) : (
                <b {...stylex.props(styles.unknown)}>?</b>
              )}
            </Stack>
          </>
        ) : null}
      </Stack>
      <VStack gap={0} xstyle={styles.text}>
        <VStack gap={0} xstyle={styles.words}>
          <HStack as="span" align="center" gap={2} justify="between">
            <Heading level={2} xstyle={styles.name}>
              {name}
              {army && isArmyNamed ? <VisuallyHidden>{armyWords(army)}</VisuallyHidden> : null}
            </Heading>
            <Others armies={others} />
          </HStack>
          {note ? <span {...stylex.props(styles.note)}>{note}</span> : null}
        </VStack>
        <HStack align="end" justify="between" xstyle={styles.foot}>
          <span>{clock}</span>
          {action}
        </HStack>
      </VStack>
    </article>
  );
}

/** The rest of a crowded table, by face. */
export function Others({ armies }: { armies: readonly FrontArmy[] }) {
  if (armies.length === 0) return null;
  return (
    <HStack as="span" gap={0.5} xstyle={styles.others}>
      {armies.map((army) => (
        <CoFace coKey={army.coKey} factionCode={army.factionCode} key={army.factionCode} />
      ))}
    </HStack>
  );
}

/** The corner an army holds: 176 by 148, in steps of 32. */
const CORNER =
  "polygon(18.2% 100%, 18.2% 78.4%, 0 78.4%, 0 56.8%, 36.4% 56.8%, 36.4% 35.2%, 18.2% 35.2%, 18.2% 13.6%, 54.5% 13.6%, 54.5% 0, 100% 0, 100% 100%)";

/** The tiles of a screen, edge to edge. */
export const boutGrid = stylex.create({
  grid: {
    display: "grid",
    gridTemplateColumns: {
      default: "repeat(auto-fill, minmax(340px, 1fr))",
      [pageLayout.phoneMedia]: "minmax(0, 1fr)",
    },
    gap: "3px",
  },
});

const styles = stylex.create({
  bout: {
    display: "flex",
    flexDirection: "column",
    minInlineSize: 0,
    minBlockSize: "300px",
    overflow: "hidden",
    color: awbrnVars.textOnInkStrong,
  },
  ground: (color: string) => ({
    backgroundColor: color,
  }),
  picture: {
    position: "relative",
    display: "block",
    flexShrink: 0,
    blockSize: "148px",
    overflow: "hidden",
  },
  mapQuiet: {
    filter: "grayscale(0.65) brightness(0.62)",
  },
  corner: {
    position: "absolute",
    insetInlineEnd: 0,
    insetBlockEnd: 0,
    inlineSize: "176px",
    blockSize: "148px",
    clipPath: CORNER,
  },
  stand: {
    position: "absolute",
    insetInlineEnd: "64px",
    insetBlockStart: 0,
    inlineSize: 0,
    blockSize: 0,
  },
  ink: (code: string | null) => ({
    color: code ? factionColorVar(code, "on") : awbrnVars.ink900,
  }),
  unknown: {
    position: "absolute",
    insetBlockStart: "10px",
    transform: "translateX(-50%)",
    fontSize: "120px",
    fontStretch: "125%",
    fontWeight: 900,
    lineHeight: 1,
  },
  crest: {
    position: "absolute",
    insetBlockStart: "58px",
    transform: "translateX(-50%)",
  },
  text: {
    flexGrow: 1,
    justifyContent: "space-between",
    gap: "12px",
    padding: "14px 16px 16px",
  },
  words: {
    gap: "4px",
    minInlineSize: 0,
  },
  name: {
    minInlineSize: 0,
    overflow: "hidden",
    color: "inherit",
    fontSize: "24px",
    fontStretch: "118%",
    fontWeight: 900,
    letterSpacing: "-0.02em",
    lineHeight: 1.15,
    textOverflow: "ellipsis",
    whiteSpace: "nowrap",
  },
  note: {
    minBlockSize: "20px",
    overflow: "hidden",
    color: awbrnVars.textOnInk,
    fontSize: awbrnVars.text14_5,
    fontWeight: 600,
    lineHeight: 1.35,
    textOverflow: "ellipsis",
    whiteSpace: "nowrap",
  },
  foot: {
    // The clock gives way before the key does.
    display: "grid",
    gridTemplateColumns: "minmax(0, 1fr) auto",
    gap: "12px",
    minBlockSize: "44px",
  },
  others: {
    flexShrink: 0,
  },
  seats: {
    display: "inline-flex",
    verticalAlign: "middle",
  },
  seat: {
    inlineSize: "14px",
    blockSize: "14px",
    boxShadow: "inset 0 0 0 2px currentColor",
  },
  seatTaken: {
    backgroundColor: "currentColor",
  },
});
