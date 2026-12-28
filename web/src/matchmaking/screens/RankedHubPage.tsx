/*
 * Async ranked play is a standing arrangement, not a queue: the player says
 * how many games ranked may hold, and the server keeps that many running.
 *
 * This surface describes the player, never the pool: no count of who else is
 * seeking and no estimated wait. Elapsed wait is a fact about this player.
 */

import { SegmentedControl } from "#/ui/SegmentedControl.tsx";
import { useMutation, useQuery, useQueryClient, useSuspenseQuery } from "@tanstack/react-query";
import { useEffect, useEffectEvent, useId, useMemo, useState, type ReactNode } from "react";
import { useAppSession } from "#/auth/useAppSession.ts";
import { useDuelMaps } from "#/home/ranked_maps.ts";
import { startRankedSeekFn, stopRankedSeekFn } from "#/matchmaking/matchmaking.functions.ts";
import { rankedKeys } from "#/matchmaking/matchmaking.keys.ts";
import {
  RANKED_POLL_INTERVAL_MS,
  rankedOverviewQueryOptions,
  rankedStandingsQueryOptions,
} from "#/matchmaking/matchmaking.queries.ts";
import { HARD_MAX_ACTIVE_MATCHES } from "#/matchmaking/matchmaking.ts";
import {
  formatRating,
  leadingOwedPairingId,
  OPEN_RANKED_POOLS,
  rankedPoolCopy,
  unlistedMatchIds,
} from "#/matchmaking/ranked_display.ts";
import type { RankedPoolSnapshot } from "#/matchmaking/ranked_overview.server.ts";
import { invalidateMatchLists } from "#/matches/matches.keys.ts";
import { formatClockDuration } from "#/matches/match_clock.ts";
import { myMatchesQueryOptions } from "#/matches/matches.queries.ts";
import type { RankedPool } from "#/matches/schemas.ts";
import { boutGrid, MatchBout } from "#/play/Bout.tsx";
import { FrontLine } from "#/play/FrontLine.tsx";
import { orderMatchRows } from "#/play/match_rows.ts";
import { useRankedMatches } from "#/play/useRankedMatches.ts";
import { useRecentArmy } from "#/play/useRecentArmy.ts";
import { HIDDEN_ARMY } from "#/play/useTable.ts";
import { PlayerLink } from "#/players/components/PlayerLink.tsx";
import { Button } from "#/ui/Button.tsx";
import { Banner } from "#/ui/Banner.tsx";
import { Figure } from "#/ui/Figure.tsx";
import { IconMinus, IconPlus } from "#/ui/icons.tsx";
import { Page } from "#/ui/Page.tsx";
import { quietKey } from "#/ui/quietKey.ts";
import { linkedRow } from "#/ui/rowLink.ts";
import { Sheet, SheetHead } from "#/ui/Sheet.tsx";
import { YouChip } from "#/ui/YouChip.tsx";
import { useListNow, usePageNow } from "#/utils/usePageNow.ts";
import { css } from "#styled/css";
import { Stack, VisuallyHidden } from "#styled/jsx";

/** How long a stepper press rests before the new capacity is saved. */
const CAPACITY_SAVE_DELAY_MS = 700;

export function RankedHubPage({
  pool,
  onSelectPool,
}: {
  pool: RankedPool;
  onSelectPool: (pool: RankedPool) => void;
}) {
  const { data: overview } = useSuspenseQuery({
    ...rankedOverviewQueryOptions(),
    // A pairing is made by the server and announced by nothing, so the hub
    // asks again on a slow interval and whenever the player returns to the tab.
    refetchInterval: RANKED_POLL_INTERVAL_MS,
    refetchOnWindowFocus: true,
  });
  const snapshot = overview.pools.find((entry) => entry.pool === pool) ?? overview.pools[0]!;

  return (
    <Stack gap="0">
      <PoolFront
        isEmailVerified={overview.isEmailVerified}
        season={overview.season}
        snapshot={snapshot}
      />
      <PoolGames snapshot={snapshot} />
      <Page>
        {/* One open pool needs no selector; one appears when a second opens. */}
        {OPEN_RANKED_POOLS.length > 1 ? (
          <SegmentedControl
            label="Ranked pool"
            onChange={onSelectPool}
            options={OPEN_RANKED_POOLS.map((entry) => ({
              value: entry,
              label: rankedPoolCopy(entry).name,
            }))}
            value={snapshot.pool}
          />
        ) : null}
        <Standings pool={snapshot.pool} />
      </Page>
    </Stack>
  );
}

/** The viewer's army across from whoever comes next, and how many games they want. */
function PoolFront({
  isEmailVerified,
  season,
  snapshot,
}: {
  isEmailVerified: boolean;
  season: { number: number; endsAt: string } | null;
  snapshot: RankedPoolSnapshot;
}) {
  const army = useRecentArmy();
  const [map = null] = useDuelMaps();
  const queryClient = useQueryClient();
  const isSeeking = snapshot.seek !== null;
  const saved = snapshot.seek?.maxActiveMatches ?? null;
  const [capacity, setCapacity] = useState(saved ?? Math.min(3, HARD_MAX_ACTIVE_MATCHES));
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (saved !== null) setCapacity(saved);
  }, [saved]);

  const refresh = () => queryClient.invalidateQueries({ queryKey: rankedKeys.overview() });
  const seekMutation = useMutation({
    mutationFn: (input: { maxActiveMatches: number }) =>
      startRankedSeekFn({
        data: { pool: snapshot.pool, maxActiveMatches: input.maxActiveMatches },
      }),
    // The stepper goes back to the saved arrangement: a value the server
    // refused is not the value in force, and a value that stays different
    // from the server would start the autosave again without end.
    onError: (mutationError: Error) => {
      setError(mutationError.message);
      if (saved !== null) setCapacity(saved);
    },
    onSuccess: () => {
      setError(null);
      return refresh();
    },
  });
  const stopMutation = useMutation({
    mutationFn: () => stopRankedSeekFn({ data: { pool: snapshot.pool } }),
    onError: (mutationError: Error) => setError(mutationError.message),
    onSuccess: () => {
      setError(null);
      return refresh();
    },
  });

  // A stepper press changes the standing arrangement, so it saves itself. The
  // delay lets a player walk the number from 1 to 5 with one write at the end.
  const saveCapacity = useEffectEvent(() => seekMutation.mutate({ maxActiveMatches: capacity }));
  const isSavingCapacity = seekMutation.isPending;
  const isStopping = stopMutation.isPending;
  useEffect(() => {
    // A save that lands after a stop would start the seek again.
    if (saved === null || saved === capacity || isSavingCapacity || isStopping) return;
    const timer = setTimeout(() => saveCapacity(), CAPACITY_SAVE_DELAY_MS);
    return () => clearTimeout(timer);
  }, [capacity, saved, isSavingCapacity, isStopping]);

  // The places the pool has yet to fill.
  const seeking = (saved ?? 0) - snapshot.inPlay.length - snapshot.pending.length;
  const isBusy = seekMutation.isPending || stopMutation.isPending;
  const [now] = usePageNow();
  const isPrimary = leadingOwedPairingId(snapshot.pending) === null;

  return (
    <FrontLine
      call={
        <Stack gap="3">
          {isEmailVerified ? (
            <div className={css(styles.call)}>
              <span aria-label="Games at a time" role="group" className={css(styles.stepper)}>
                <Button
                  icon={<IconMinus />}
                  isDisabled={isBusy || capacity <= 1}
                  isIconOnly
                  label="Fewer games at a time"
                  onClick={() => setCapacity((value) => clamp(value - 1))}
                  css={quietKey.outline}
                />
                <Figure
                  css={{ minInlineSize: "1ch", fontSize: "[42px]", textAlign: "center" }}
                  size="lg"
                >
                  <output aria-live="polite">{capacity}</output>
                </Figure>
                <Button
                  icon={<IconPlus />}
                  isDisabled={isBusy || capacity >= HARD_MAX_ACTIVE_MATCHES}
                  isIconOnly
                  label="More games at a time"
                  onClick={() => setCapacity((value) => clamp(value + 1))}
                  css={quietKey.outline}
                />
                <span className={css(styles.stepWord)}>
                  {capacity === 1 ? "game" : "games"} at a time
                </span>
              </span>
              {isSeeking ? (
                <>
                  {seeking > 0 ? (
                    <b className={css(styles.seeking)}>
                      Seeking <span className={css({ textStyle: "figure" })}>{seeking}</span>
                    </b>
                  ) : null}
                  <Button
                    clickAction={() => stopMutation.mutate()}
                    isLoading={stopMutation.isPending}
                    label="Stop seeking"
                    css={css.raw(quietKey.outline, styles.go)}
                  />
                </>
              ) : (
                <Button
                  clickAction={() => seekMutation.mutate({ maxActiveMatches: capacity })}
                  data-go=""
                  isLoading={seekMutation.isPending}
                  label="Start seeking"
                  variant={isPrimary ? "primary" : "secondary"}
                  css={styles.go}
                />
              )}
            </div>
          ) : (
            <Banner
              description="One verified address each, so nobody holds two places in the pool."
              status="info"
              title="Verify your email to play ranked"
            />
          )}
          {error ? <Banner title={error} /> : null}
        </Stack>
      }
      far={HIDDEN_ARMY}
      isShort
      map={map}
      near={army}
      over={
        <span className={css(styles.season)}>
          {season
            ? `Season ${season.number}, ${formatClockDuration(Date.parse(season.endsAt) - now)} left`
            : "No season running"}
        </span>
      }
      title="Ranked"
    />
  );
}

function clamp(value: number): number {
  return Math.min(HARD_MAX_ACTIVE_MATCHES, Math.max(1, Math.round(value)));
}

/** The pool's games: pairings to confirm and turns to play. */
function PoolGames({ snapshot }: { snapshot: RankedPoolSnapshot }) {
  const queryClient = useQueryClient();
  const { data: mine } = useQuery(myMatchesQueryOptions());
  const ranked = useRankedMatches();
  const rows = useMemo(() => {
    const ids = new Set([...snapshot.inPlay, ...snapshot.pending].map((game) => game.matchId));
    return orderMatchRows(
      (mine?.matches ?? []).filter((match) => ids.has(match.matchId)),
      ranked,
    );
  }, [mine, ranked, snapshot]);
  const now = useListNow(rows.map((row) => row.deadlineAt));
  const leadingOwedId = leadingOwedPairingId(snapshot.pending);

  // The pool hears of a new pairing first; its tile comes from the player's list.
  const unlisted = mine ? unlistedMatchIds(snapshot, mine.matches).join() : "";
  useEffect(() => {
    if (unlisted !== "") void invalidateMatchLists(queryClient);
  }, [queryClient, unlisted]);

  if (rows.length === 0) return null;
  return (
    <section aria-label="Your ranked games" className={css(boutGrid.grid)}>
      {rows.map((row) => (
        <MatchBout
          isAboveFold
          isKeyPrimary={row.match.matchId === leadingOwedId}
          key={row.match.matchId}
          now={now}
          row={row}
        />
      ))}
    </section>
  );
}

/** A phone drops the games column. */
function Standings({ pool }: { pool: RankedPool }) {
  const headingId = useId();
  const session = useAppSession();
  const { data } = useQuery(rankedStandingsQueryOptions(pool));
  if (!data) return null;
  const viewer = data.viewer;

  // Nobody to stand among yet, and no place of the viewer's own.
  if (data.entries.length === 0 && viewer === null) return null;

  return (
    <Sheet aria-labelledby={headingId}>
      <SheetHead>
        <h2 className={css({ textStyle: "h3" })} id={headingId}>
          Standings
        </h2>
      </SheetHead>
      <table className={css(styles.table)}>
        <thead>
          <tr>
            <th className={css(styles.th, styles.placeCell)} scope="col">
              <span aria-hidden="true">#</span>
              <VisuallyHidden>Place</VisuallyHidden>
            </th>
            <th className={css(styles.th)} scope="col">
              Player
            </th>
            <th className={css(styles.th, styles.ratingCell)} scope="col">
              Rating
            </th>
            <th className={css(styles.th, styles.gamesCell, styles.notPhoneCell)} scope="col">
              Games
            </th>
          </tr>
        </thead>
        <tbody>
          {data.entries.map((entry) => (
            <StandingRow
              isProvisional={entry.isProvisional}
              isViewer={entry.isViewer}
              key={entry.userId}
              name={entry.name}
              place={entry.rank}
              rating={entry.rating}
              ratedMatches={entry.ratedMatches}
              userId={entry.userId}
            />
          ))}
          {/* Below the listed places, or with none yet, the viewer still sees theirs. */}
          {viewer && session ? (
            <StandingRow
              isProvisional={viewer.isProvisional}
              isViewer
              name={session.user.name}
              place={
                viewer.rank ?? (
                  <>
                    <span aria-hidden="true">–</span>
                    <VisuallyHidden>Not placed yet</VisuallyHidden>
                  </>
                )
              }
              rating={viewer.rating}
              ratedMatches={viewer.ratedMatches}
              userId={session.user.id}
            />
          ) : null}
        </tbody>
      </table>
    </Sheet>
  );
}

/** The name's link stretches over the row, so the whole row opens the profile. */
function StandingRow({
  isProvisional,
  isViewer,
  name,
  place,
  rating,
  ratedMatches,
  userId,
}: {
  isProvisional: boolean;
  isViewer: boolean;
  name: string;
  place: ReactNode;
  rating: number;
  ratedMatches: number;
  userId: string;
}) {
  return (
    <tr className={css(linkedRow, isViewer && styles.youRow)}>
      <td className={css(styles.td, styles.placeCell, { textStyle: "figure" })}>{place}</td>
      <td className={css(styles.td)}>
        <span className={css(styles.player)}>
          <PlayerLink reach="row" userId={userId} css={styles.playerName}>
            {name}
          </PlayerLink>
          {isViewer ? <YouChip /> : null}
        </span>
      </td>
      <td className={css(styles.td, styles.ratingCell, { textStyle: "figure" }, styles.rating)}>
        {formatRating(rating, isProvisional)}
      </td>
      <td
        className={css(
          styles.td,
          styles.gamesCell,
          { textStyle: "figure" },
          styles.games,
          styles.notPhoneCell,
        )}
      >
        {ratedMatches}
      </td>
    </tr>
  );
}

const styles = {
  call: css.raw({
    display: "flex",
    flexWrap: "wrap",
    alignItems: "center",
    justifyContent: "space-between",
    gap: "4",
  }),
  go: css.raw({
    minBlockSize: "56px",
    paddingInline: "[26px]",
    fontSize: "20",
    flexGrow: { base: "0", _phone: "1" },
  }),
  season: css.raw({ marginBlockStart: "2", fontSize: "15", fontWeight: "700" }),
  stepper: css.raw({ display: "inline-flex", alignItems: "center", gap: "3" }),
  capacity: css.raw({ minInlineSize: "1ch", fontSize: "[42px]", textAlign: "center" }),
  seeking: css.raw({ marginInlineStart: "auto", fontSize: "20" }),
  stepWord: css.raw({ fontSize: "15", fontWeight: "650" }),
  table: css.raw({
    inlineSize: "100%",
    tableLayout: "fixed",
    borderCollapse: "collapse",
    fontSize: "14.5",
  }),
  th: css.raw({
    paddingBlock: "2.5",
    paddingInline: "5",
    borderBlockEndColor: "rule",
    borderBlockEndStyle: "solid",
    borderBlockEndWidth: "1px",
    color: "text.secondary",
    fontSize: "12",
    fontWeight: "650",
    letterSpacing: "0.1em",
    textAlign: "start",
    textTransform: "uppercase",
    fontStretch: "85%",
  }),
  td: css.raw({
    paddingBlock: "3",
    paddingInline: "5",
    borderBlockEndColor: "rule",
    borderBlockEndStyle: "solid",
    borderBlockEndWidth: "1px",
  }),
  placeCell: css.raw({ inlineSize: "48px" }),
  ratingCell: css.raw({ inlineSize: "84px", textAlign: "end" }),
  gamesCell: css.raw({ inlineSize: "88px", textAlign: "end" }),
  notPhoneCell: css.raw({ display: { base: "table-cell", _phone: "none" } }),
  rating: css.raw({ fontSize: "15", fontWeight: "600" }),
  games: css.raw({ fontSize: "13", color: "text.secondary" }),
  youRow: css.raw({
    backgroundColor: { base: "mark.wash", _hover: "mark.wash", _active: "mark.wash" },
  }),
  player: css.raw({ display: "inline-flex", alignItems: "center", gap: "2", minInlineSize: "0" }),
  playerName: css.raw({
    minInlineSize: "0",
    overflow: "hidden",
    textOverflow: "ellipsis",
    whiteSpace: "nowrap",
    fontWeight: "700",
  }),
};
