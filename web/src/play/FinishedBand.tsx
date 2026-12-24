import { Heading } from "@astryxdesign/core/Heading";
import { HStack, Stack, VStack } from "@astryxdesign/core/Stack";
import { VisuallyHidden } from "@astryxdesign/core/VisuallyHidden";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import * as stylex from "@stylexjs/stylex";
import { CoArt } from "#/components/CoArt.tsx";
import { mapScreenshotSize } from "#/maps/map_screenshot.ts";
import { mapCatalogEntryQueryOptions } from "#/maps/maps.queries.ts";
import {
  formatReportResult,
  formatSeatResultReason,
  opposingSeats,
  viewerOutcome,
} from "#/matches/match_history.ts";
import type { MatchHistoryEntry } from "#/matches/schemas.ts";
import { armyWords } from "#/play/FrontLine.tsx";
import { HIDDEN_ARMY, seatArmy } from "#/play/useTable.ts";
import { PlayerLink } from "#/players/components/PlayerLink.tsx";
import { awbrnVars } from "#/themes/awbrnTokens.stylex.ts";
import { factionColorVar } from "#/ui/faction_colors.ts";
import { figureStyles } from "#/ui/Figure.tsx";
import { LocalDay } from "#/ui/LocalDay.tsx";
import { pageLayout } from "#/ui/pageLayout.stylex.ts";
import { rowLinkStyles } from "#/ui/rowLink.ts";

/**
 * A finished match as a band of the enemy's ground. All of it is the way to
 * its replay, but for the opponents' names, which lead to their profiles.
 */
export function FinishedBand({ entry }: { entry: MatchHistoryEntry }) {
  const own = entry.seats.filter((seat) => entry.playerSlotIndexes.includes(seat.slotIndex));
  const enemies = opposingSeats(entry.seats, entry.playerSlotIndexes);
  const isHotseat = own.length > 1;
  const { label, isWin } = formatReportResult({
    isHotseat,
    outcome: viewerOutcome(own),
    placement: own[0]?.placement ?? null,
    seatCount: entry.seats.length,
  });
  // A player alone at the table faced themselves.
  const facing = enemies[0] ?? own.at(-1);
  const enemy = facing ? seatArmy(facing) : HIDDEN_ARMY;
  const code = enemy.factionCode;
  // A winner's own record says nothing of how the other army went.
  const reason = own[0]?.reason ?? (enemies.length === 1 ? enemies[0]!.reason : null);
  const rating = isHotseat ? null : ratingMove(own[0]);
  const isCrowd = enemies.length > 1;
  return (
    <HStack
      xstyle={[
        rowLinkStyles.row,
        styles.band,
        styles.ground(code ? factionColorVar(code, "wash") : awbrnVars.ink800),
      ]}
    >
      <MapStrip entry={entry} />
      <VStack gap={0} xstyle={styles.words}>
        <Heading level={3} xstyle={[styles.result, !isWin && styles.notWon]}>
          <Link
            aria-label={[
              enemies.length > 0
                ? `${label} against ${enemies.map((seat) => seat.userName).join(", ")}`
                : label,
              entry.mapName,
            ].join(", ")}
            params={{ matchId: entry.matchId }}
            to="/matches/$matchId"
            {...stylex.props(rowLinkStyles.stretch, styles.replay)}
          >
            {label}
          </Link>
        </Heading>
        {enemies.length === 0 ? null : (
          <b {...stylex.props(styles.against, isCrowd && styles.crowd)}>
            against
            {enemies.map((seat, index) => (
              <span key={seat.slotIndex} {...stylex.props(styles.opponent)}>
                {seat.userId ? (
                  <PlayerLink reach={isCrowd ? "line" : "target"} userId={seat.userId}>
                    <span {...stylex.props(styles.name)}>{seat.userName}</span>
                  </PlayerLink>
                ) : (
                  <span {...stylex.props(styles.name)}>{seat.userName}</span>
                )}
                {index < enemies.length - 1 ? "," : null}
              </span>
            ))}
            <VisuallyHidden>{armyWords(enemy)}</VisuallyHidden>
          </b>
        )}
        <span {...stylex.props(styles.quiet)}>
          {reason ? `${formatSeatResultReason(null, reason)}, ` : null}
          {entry.mapName}, <LocalDay at={entry.completedAt} />
        </span>
      </VStack>
      {rating ? (
        <HStack as="span" xstyle={styles.rating}>
          <VisuallyHidden>Rating </VisuallyHidden>
          <b {...stylex.props(figureStyles.figure, styles.after)}>{rating.after}</b>
          <b {...stylex.props(figureStyles.figure)}>{rating.change}</b>
        </HStack>
      ) : null}
      <Stack aria-hidden="true" as="span" xstyle={styles.stand}>
        <Stack
          as="span"
          xstyle={[
            styles.steps,
            styles.ground(code ? factionColorVar(code, "accent") : awbrnVars.ink600),
          ]}
        />
        <CoArt coKey={enemy.coKey} facing="left" x="58%" y={6} />
      </Stack>
    </HStack>
  );
}

function ratingMove(seat: MatchHistoryEntry["seats"][number] | undefined) {
  if (!seat || seat.ratingBefore === null || seat.ratingAfter === null) return null;
  const after = Math.round(seat.ratingAfter);
  const change = after - Math.round(seat.ratingBefore);
  return { after, change: change >= 0 ? `+${change}` : `−${-change}` };
}

function MapStrip({ entry }: { entry: MatchHistoryEntry }) {
  const { data: map } = useQuery(mapCatalogEntryQueryOptions(entry.mapId, entry.mapRevision));
  if (!map) return <Stack as="span" xstyle={styles.map} />;
  const picture = mapScreenshotSize("full", map.width, map.height);
  return (
    <Stack aria-hidden="true" as="span" xstyle={styles.map}>
      <img
        alt=""
        decoding="async"
        height={picture.height}
        loading="lazy"
        src={map.screenshot.full}
        width={picture.width}
        {...stylex.props(styles.picture, styles.at(picture.width / 2, picture.height / 2))}
      />
    </Stack>
  );
}

const PHONE = pageLayout.phoneMedia;

export const bandList = stylex.create({
  list: {
    display: "grid",
    gridTemplateColumns: "minmax(0, 1fr)",
    gap: "3px",
    margin: 0,
    padding: 0,
    listStyle: "none",
  },
  // On a phone, edge to edge past the page's gutter.
  bleed: {
    marginInline: { default: 0, [pageLayout.phoneMedia]: `calc(-1 * ${pageLayout.gutterPhone})` },
  },
});

const styles = stylex.create({
  // Its pictures lie at its back (z -1), under its focus ring and the replay link.
  band: {
    isolation: "isolate",
    alignItems: "stretch",
    minBlockSize: { default: "112px", [PHONE]: "104px" },
    overflow: "hidden",
    color: awbrnVars.textOnInkStrong,
  },
  ground: (color: string) => ({ backgroundColor: color }),
  map: {
    position: "relative",
    zIndex: -1,
    flexShrink: 0,
    inlineSize: { default: "240px", [PHONE]: "76px" },
    overflow: "hidden",
    backgroundColor: awbrnVars.ink700,
  },
  picture: {
    position: "absolute",
    maxInlineSize: "none",
    imageRendering: "pixelated",
  },
  at: (halfWidth: number, halfHeight: number) => ({
    left: `calc(round(50%, 1px) - ${halfWidth}px)`,
    top: `calc(round(50%, 1px) - ${halfHeight}px)`,
  }),
  words: {
    flexGrow: 1,
    justifyContent: "center",
    gap: "4px",
    minInlineSize: 0,
    paddingBlock: "8px",
    paddingInline: { default: "20px", [PHONE]: "12px" },
  },
  result: {
    color: "inherit",
    fontSize: { default: "34px", [PHONE]: "26px" },
    fontStretch: "125%",
    fontWeight: 900,
    letterSpacing: "-0.03em",
    lineHeight: 1,
  },
  notWon: {
    color: awbrnVars.textOnInk,
  },
  replay: {
    color: "inherit",
    textDecoration: "none",
  },
  against: {
    display: "flex",
    columnGap: "4px",
    // An upright phone gives a long name the line under "against".
    flexWrap: { default: "nowrap", [pageLayout.uprightPhoneMedia]: "wrap" },
    fontSize: awbrnVars.text15,
    lineHeight: 1.25,
  },
  // Several names wrap, each line tall enough to press one of them.
  crowd: {
    flexWrap: "wrap",
    lineHeight: "32px",
  },
  opponent: {
    display: "flex",
    minInlineSize: 0,
  },
  name: {
    display: "block",
    overflow: "hidden",
    textOverflow: "ellipsis",
    whiteSpace: "nowrap",
  },
  quiet: {
    overflow: "hidden",
    lineHeight: 1.25,
    textOverflow: "ellipsis",
    color: awbrnVars.textOnInk,
    fontSize: awbrnVars.text14,
    fontWeight: 550,
    // A phone breaks the line before it cuts the date.
    whiteSpace: { default: "nowrap", [PHONE]: "normal" },
  },
  rating: {
    display: "grid",
    alignContent: "center",
    justifyItems: "end",
    flexShrink: 0,
    paddingInlineEnd: { default: "20px", [PHONE]: "8px" },
    fontSize: awbrnVars.text15,
  },
  after: {
    fontSize: { default: "30px", [PHONE]: "22px" },
    fontStretch: "66%",
    fontWeight: 900,
    lineHeight: 1,
  },
  // The army's ground, taken in steps of a tile.
  stand: {
    position: "relative",
    zIndex: -1,
    flexShrink: 0,
    inlineSize: { default: "160px", [PHONE]: "96px" },
  },
  steps: {
    position: "absolute",
    inset: 0,
    clipPath: "polygon(32px 0, 100% 0, 100% 100%, 0 100%, 0 64px, 16px 64px, 16px 32px, 32px 32px)",
  },
});
