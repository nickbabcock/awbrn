import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { CoArt } from "#/components/CoArt.tsx";
import { MapCrop } from "#/maps/components/MapCrop.tsx";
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
import { LocalDay } from "#/ui/LocalDay.tsx";
import { linkedRow, rowLink } from "#/ui/rowLink.ts";
import { css } from "#styled/css";
import { VisuallyHidden } from "#styled/jsx";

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
    <div
      data-army={code ?? undefined}
      className={css({ display: "flex" }, linkedRow, styles.band, {
        backgroundColor: { base: "army.wash", _hover: "army.wash", _active: "army.wash" },
      })}
    >
      <MapStrip entry={entry} />
      <div className={css(styles.words)}>
        <h3 className={css(styles.result, !isWin && styles.notWon)}>
          <Link
            aria-label={[
              enemies.length > 0
                ? `${label} against ${enemies.map((seat) => seat.userName).join(", ")}`
                : label,
              entry.mapName,
            ].join(", ")}
            params={{ matchId: entry.matchId }}
            to="/matches/$matchId"
            className={css(rowLink, styles.replay)}
            data-row-link=""
          >
            {label}
          </Link>
        </h3>
        {enemies.length === 0 ? null : (
          <b className={css(styles.against, isCrowd && styles.crowd)}>
            against
            {enemies.map((seat, index) => (
              <span key={seat.slotIndex} className={css(styles.opponent)}>
                {seat.userId ? (
                  <PlayerLink reach={isCrowd ? "line" : "target"} userId={seat.userId}>
                    <span className={css(styles.name)}>{seat.userName}</span>
                  </PlayerLink>
                ) : (
                  <span className={css(styles.name)}>{seat.userName}</span>
                )}
                {index < enemies.length - 1 ? "," : null}
              </span>
            ))}
            <VisuallyHidden>{armyWords(enemy)}</VisuallyHidden>
          </b>
        )}
        <span className={css(styles.quiet)}>
          {reason ? `${formatSeatResultReason(null, reason)}, ` : null}
          {entry.mapName}, <LocalDay at={entry.completedAt} />
        </span>
      </div>
      {rating ? (
        <span className={css(styles.rating)}>
          <VisuallyHidden>Rating </VisuallyHidden>
          <b className={css(styles.after)}>{rating.after}</b>
          <b className={css({ textStyle: "figure" })}>{rating.change}</b>
        </span>
      ) : null}
      <span aria-hidden="true" className={css(styles.stand)}>
        <span
          data-army={code ?? undefined}
          className={css(styles.steps, {
            backgroundColor: { base: "army.accent", _noArmy: "ink.600" },
          })}
        />
        <CoArt coKey={enemy.coKey} facing="left" x="58%" y={6} />
      </span>
    </div>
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
  return (
    <span aria-hidden="true" className={css(styles.map)}>
      {map ? <MapCrop map={map} /> : null}
    </span>
  );
}

export const bandList = {
  list: css.raw({
    display: "grid",
    gridTemplateColumns: "minmax(0, 1fr)",
    gap: "[3px]",
    margin: "0",
    padding: "0",
    listStyle: "none",
  }),
  // On a phone, edge to edge past the page's gutter.
  bleed: css.raw({ marginInline: { base: "0", _phone: "[calc(-1 * 16px)]" } }),
};

const styles = {
  // Its pictures lie at its back (z -1), under its focus ring and the replay link.
  band: css.raw({
    isolation: "isolate",
    alignItems: "stretch",
    minBlockSize: { base: "112px", _phone: "104px" },
    overflow: "hidden",
    color: "text",
  }),
  map: css.raw({
    display: "flex",
    flexDirection: "column",
    position: "relative",
    zIndex: "-1",
    flexShrink: "0",
    inlineSize: { base: "240px", _phone: "76px" },
    overflow: "hidden",
    backgroundColor: "ink.700",
  }),
  words: css.raw({
    display: "flex",
    flexDirection: "column",
    flexGrow: "1",
    justifyContent: "center",
    gap: "1",
    minInlineSize: "0",
    paddingBlock: "2",
    paddingInline: { base: "5", _phone: "3" },
  }),
  result: css.raw({
    color: "inherit",
    fontSize: { base: "[34px]", _phone: "26" },
    fontStretch: "125%",
    fontWeight: "900",
    letterSpacing: "-0.03em",
    lineHeight: "1",
  }),
  notWon: css.raw({ color: "text.body" }),
  replay: css.raw({ color: "inherit", textDecoration: "none" }),
  against: css.raw({
    display: "flex",
    columnGap: "1",
    // An upright phone gives a long name the line under "against".
    flexWrap: { base: "nowrap", _upright: "wrap" },
    fontSize: "15",
    lineHeight: "1.25",
  }),
  // Several names wrap, each line tall enough to press one of them.
  crowd: css.raw({ flexWrap: { base: "wrap", _upright: "wrap" }, lineHeight: "32px" }),
  opponent: css.raw({ display: "flex", minInlineSize: "0" }),
  name: css.raw({
    display: "block",
    overflow: "hidden",
    textOverflow: "ellipsis",
    whiteSpace: "nowrap",
  }),
  quiet: css.raw({
    overflow: "hidden",
    lineHeight: "1.25",
    textOverflow: "ellipsis",
    color: "text.body",
    fontSize: "14",
    fontWeight: "550",
    // A phone breaks the line before it cuts the date.
    whiteSpace: { base: "nowrap", _phone: "normal" },
  }),
  rating: css.raw({
    display: "grid",
    alignContent: "center",
    justifyItems: "end",
    flexShrink: "0",
    paddingInlineEnd: { base: "5", _phone: "2" },
    fontSize: "15",
  }),
  after: css.raw({
    textStyle: "figure",
    fontSize: { base: "[30px]", _phone: "22" },
    fontStretch: "66%",
    fontWeight: "900",
    lineHeight: "1",
  }),
  // The army's ground, taken in steps of a tile.
  stand: css.raw({
    display: "flex",
    flexDirection: "column",
    position: "relative",
    zIndex: "-1",
    flexShrink: "0",
    inlineSize: { base: "160px", _phone: "96px" },
  }),
  steps: css.raw({
    display: "flex",
    flexDirection: "column",
    position: "absolute",
    inset: "0",
    clipPath: "polygon(32px 0, 100% 0, 100% 100%, 0 100%, 0 64px, 16px 64px, 16px 32px, 32px 32px)",
  }),
};
