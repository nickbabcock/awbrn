/*
 * Async ranked play is a standing arrangement, not a queue: the player says
 * how many games ranked may hold, and the server keeps that many running.
 *
 * This surface describes the player, never the pool: no count of who else is
 * seeking and no estimated wait. Elapsed wait is a fact about this player.
 */

import { Heading } from "@astryxdesign/core/Heading";
import { Icon } from "@astryxdesign/core/Icon";
import { SegmentedControl, SegmentedControlItem } from "@astryxdesign/core/SegmentedControl";
import { HStack, VStack } from "@astryxdesign/core/Stack";
import { Text } from "@astryxdesign/core/Text";
import { colorVars, textSizeVars } from "@astryxdesign/core/theme/tokens.stylex";
import { VisuallyHidden } from "@astryxdesign/core/VisuallyHidden";
import {
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
  useSuspenseQuery,
} from "@tanstack/react-query";
import * as stylex from "@stylexjs/stylex";
import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import { useAppSession } from "#/auth/useAppSession.ts";
import { duelMaps } from "#/home/home_maps.ts";
import { rankedMapsQueryOptions } from "#/home/ranked_maps.ts";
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
} from "#/matchmaking/ranked_display.ts";
import type { RankedPoolSnapshot } from "#/matchmaking/ranked_overview.server.ts";
import { DAY_MS, formatClockDuration, HOUR_MS } from "#/matches/match_clock.ts";
import { invalidateMatchLists } from "#/matches/matches.keys.ts";
import { myMatchesQueryOptions } from "#/matches/matches.queries.ts";
import type { RankedPool } from "#/matches/schemas.ts";
import { Bout, boutGrid, MatchBout } from "#/play/Bout.tsx";
import { FrontLine } from "#/play/FrontLine.tsx";
import { headingLooks } from "#/play/headings.ts";
import { orderMatchRows } from "#/play/match_rows.ts";
import { useListNow, useRankedMatches } from "#/play/useRankedMatches.ts";
import { useRecentArmy } from "#/play/useRecentArmy.ts";
import { HIDDEN_ARMY } from "#/play/useTable.ts";
import { PlayerLink } from "#/players/components/PlayerLink.tsx";
import { awbrnVars } from "#/themes/awbrnTokens.stylex.ts";
import { Button } from "#/ui/Button.tsx";
import { EmptySheet, ProblemBanner } from "#/ui/EmptySheet.tsx";
import { Figure, figureStyles } from "#/ui/Figure.tsx";
import { IconMinus, IconPlus } from "#/ui/icons.tsx";
import { Page } from "#/ui/Page.tsx";
import { pageLayout } from "#/ui/pageLayout.stylex.ts";
import { quietKey } from "#/ui/quietKey.ts";
import { rowLinkStyles } from "#/ui/rowLink.ts";
import { Sheet, SheetHead } from "#/ui/Sheet.tsx";
import { TimeLeft } from "#/ui/TimeLeft.tsx";
import { YouChip } from "#/ui/YouChip.tsx";
import { formatCompactDuration } from "#/utils/time.ts";
import { usePageNow } from "#/utils/usePageNow.ts";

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
    <VStack gap={0}>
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
            onChange={(value) => onSelectPool(value as RankedPool)}
            value={snapshot.pool}
          >
            {OPEN_RANKED_POOLS.map((entry) => (
              <SegmentedControlItem key={entry} label={rankedPoolCopy(entry).name} value={entry} />
            ))}
          </SegmentedControl>
        ) : null}
        <Standings pool={snapshot.pool} />
      </Page>
    </VStack>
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
  const { data: catalog } = useInfiniteQuery(rankedMapsQueryOptions());
  const map = duelMaps(catalog?.pages.flatMap((page) => page.maps) ?? [])[0] ?? null;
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
  const saveCapacityRef = useRef(seekMutation.mutate);
  saveCapacityRef.current = seekMutation.mutate;
  const isSavingCapacity = seekMutation.isPending;
  useEffect(() => {
    if (saved === null || saved === capacity || isSavingCapacity) return;
    const timer = setTimeout(
      () => saveCapacityRef.current({ maxActiveMatches: capacity }),
      CAPACITY_SAVE_DELAY_MS,
    );
    return () => clearTimeout(timer);
  }, [capacity, saved, isSavingCapacity]);

  const isBusy = seekMutation.isPending || stopMutation.isPending;
  const [now] = usePageNow();
  const isPrimary = leadingOwedPairingId(snapshot.pending) === null;

  return (
    <FrontLine
      call={
        <VStack gap={3}>
          {isEmailVerified ? (
            <HStack xstyle={styles.call}>
              <HStack as="span" aria-label="Games at a time" role="group" xstyle={styles.stepper}>
                <Button
                  icon={<Icon icon={IconMinus} />}
                  isDisabled={isBusy || capacity <= 1}
                  isIconOnly
                  label="Fewer games at a time"
                  onClick={() => setCapacity((value) => clamp(value - 1))}
                  xstyle={quietKey.outline}
                />
                <Figure size="lg" xstyle={styles.capacity}>
                  <output aria-live="polite">{capacity}</output>
                </Figure>
                <Button
                  icon={<Icon icon={IconPlus} />}
                  isDisabled={isBusy || capacity >= HARD_MAX_ACTIVE_MATCHES}
                  isIconOnly
                  label="More games at a time"
                  onClick={() => setCapacity((value) => clamp(value + 1))}
                  xstyle={quietKey.outline}
                />
                <span {...stylex.props(styles.stepWord)}>
                  {capacity === 1 ? "game" : "games"} at a time
                </span>
              </HStack>
              {isSeeking ? (
                <Button
                  clickAction={() => stopMutation.mutate()}
                  isLoading={stopMutation.isPending}
                  label="Stop seeking"
                  xstyle={[quietKey.outline, styles.go]}
                />
              ) : (
                <Button
                  clickAction={() => seekMutation.mutate({ maxActiveMatches: capacity })}
                  data-go=""
                  isLoading={seekMutation.isPending}
                  label="Start seeking"
                  variant={isPrimary ? "primary" : "secondary"}
                  xstyle={styles.go}
                />
              )}
            </HStack>
          ) : (
            <ProblemBanner
              description="One verified address each, so nobody holds two places in the pool."
              status="info"
              title="Verify your email to play ranked"
            />
          )}
          {error ? <ProblemBanner title={error} /> : null}
        </VStack>
      }
      far={HIDDEN_ARMY}
      isShort
      map={map}
      near={army}
      over={
        <span {...stylex.props(styles.season)}>
          {season
            ? `Season ${season.number}, ${formatCompactDuration(Date.parse(season.endsAt) - now)} left`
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

/** The pool's games: pairings to confirm, turns to play, and the seats still looking. */
function PoolGames({ snapshot }: { snapshot: RankedPoolSnapshot }) {
  const queryClient = useQueryClient();
  const { data: mine } = useQuery(myMatchesQueryOptions());
  const { confirmDeadlines, rankedMaps } = useRankedMatches(true);
  const rows = useMemo(() => {
    const ids = new Set([...snapshot.inPlay, ...snapshot.pending].map((game) => game.matchId));
    return orderMatchRows(
      (mine?.matches ?? []).filter((match) => ids.has(match.matchId)),
      confirmDeadlines,
      rankedMaps,
    );
  }, [confirmDeadlines, mine, rankedMaps, snapshot]);
  const seekAt = snapshot.seek ? Date.parse(snapshot.seek.createdAt) : null;
  const now = useListNow([
    ...rows.map((row) => row.deadlineAt),
    ...(seekAt === null ? [] : [seekAt + HOUR_MS, seekAt + DAY_MS]),
  ]);
  const seeking = snapshot.seek
    ? Math.max(0, snapshot.seek.maxActiveMatches - snapshot.inPlay.length - snapshot.pending.length)
    : 0;
  const leadingOwedId = leadingOwedPairingId(snapshot.pending);

  // A window that runs out owes nothing, so the pool is read again at once
  // rather than at its next poll.
  const windowEnd = Math.min(...snapshot.pending.map((pairing) => Date.parse(pairing.deadlineAt)));
  const isWindowOver = windowEnd <= now;
  useEffect(() => {
    if (!isWindowOver) return;
    void queryClient.invalidateQueries({ queryKey: rankedKeys.overview() });
    void invalidateMatchLists(queryClient);
  }, [isWindowOver, queryClient]);

  if (rows.length + seeking === 0) return null;
  return (
    <section aria-label="Your ranked games" {...stylex.props(boutGrid.grid)}>
      {rows.map((row) => (
        <MatchBout
          isAboveFold
          isKeyPrimary={row.match.matchId === leadingOwedId}
          key={row.match.matchId}
          now={now}
          row={row}
        />
      ))}
      {Array.from({ length: seeking }, (_, index) => (
        <Bout
          army={HIDDEN_ARMY}
          clock={
            <TimeLeft
              label={`Looking for ${formatClockDuration(now - seekAt!)}`}
              size="tile"
              tone="theirs"
              value={formatClockDuration(now - seekAt!)}
            />
          }
          key={`seek-${index}`}
          map={null}
          name="Seeking"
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

  if (data.entries.length === 0 && viewer === null) {
    return <EmptySheet title="No confirmed ratings yet" />;
  }

  return (
    <Sheet aria-labelledby={headingId}>
      <SheetHead>
        <Heading id={headingId} level={2} xstyle={headingLooks.title}>
          Standings
        </Heading>
      </SheetHead>
      <table {...stylex.props(styles.table)}>
        <thead>
          <tr>
            <th {...stylex.props(styles.th, styles.placeCell)} scope="col">
              <Text aria-hidden="true" color="inherit" type="inherit">
                #
              </Text>
              <VisuallyHidden>Place</VisuallyHidden>
            </th>
            <th {...stylex.props(styles.th)} scope="col">
              Player
            </th>
            <th {...stylex.props(styles.th, styles.ratingCell)} scope="col">
              Rating
            </th>
            <th {...stylex.props(styles.th, styles.gamesCell, styles.notPhoneCell)} scope="col">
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
                    <Text aria-hidden="true" color="inherit" type="inherit">
                      –
                    </Text>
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
    <tr {...stylex.props(rowLinkStyles.row, isViewer && styles.youRow)}>
      <td {...stylex.props(styles.td, styles.placeCell, figureStyles.figure)}>{place}</td>
      <td {...stylex.props(styles.td)}>
        <HStack as="span" xstyle={styles.player}>
          <PlayerLink reach="row" userId={userId} xstyle={styles.playerName}>
            {name}
          </PlayerLink>
          {isViewer ? <YouChip /> : null}
        </HStack>
      </td>
      <td {...stylex.props(styles.td, styles.ratingCell, figureStyles.figure, styles.rating)}>
        {formatRating(rating, isProvisional)}
      </td>
      <td
        {...stylex.props(
          styles.td,
          styles.gamesCell,
          figureStyles.figure,
          styles.games,
          styles.notPhoneCell,
        )}
      >
        {ratedMatches}
      </td>
    </tr>
  );
}

const styles = stylex.create({
  call: {
    display: "flex",
    flexWrap: "wrap",
    alignItems: "center",
    justifyContent: "space-between",
    gap: "16px",
  },
  go: {
    minBlockSize: "56px",
    paddingInline: "26px",
    fontSize: "20px",
    flexGrow: { default: 0, [pageLayout.phoneMedia]: 1 },
  },
  season: {
    marginBlockStart: "8px",
    fontSize: awbrnVars.text15,
    fontWeight: 700,
  },
  stepper: {
    display: "inline-flex",
    alignItems: "center",
    gap: "12px",
  },
  capacity: {
    minInlineSize: "1ch",
    fontSize: "42px",
    textAlign: "center",
  },
  stepWord: {
    fontSize: awbrnVars.text15,
    fontWeight: 650,
  },
  table: {
    inlineSize: "100%",
    tableLayout: "fixed",
    borderCollapse: "collapse",
    fontSize: awbrnVars.text14_5,
  },
  th: {
    paddingBlock: "10px",
    paddingInline: "20px",
    borderBlockEndColor: awbrnVars.rule,
    borderBlockEndStyle: "solid",
    borderBlockEndWidth: "1px",
    color: colorVars["--color-text-secondary"],
    fontSize: awbrnVars.text12,
    fontWeight: 650,
    letterSpacing: "0.1em",
    textAlign: "start",
    textTransform: "uppercase",
    fontStretch: "85%",
  },
  td: {
    paddingBlock: "12px",
    paddingInline: "20px",
    borderBlockEndColor: awbrnVars.rule,
    borderBlockEndStyle: "solid",
    borderBlockEndWidth: "1px",
  },
  placeCell: {
    inlineSize: "48px",
  },
  ratingCell: {
    inlineSize: "84px",
    textAlign: "end",
  },
  gamesCell: {
    inlineSize: "72px",
    textAlign: "end",
  },
  notPhoneCell: {
    display: {
      default: "table-cell",
      [pageLayout.phoneMedia]: "none",
    },
  },
  rating: {
    fontSize: textSizeVars["--font-size-base"],
    fontWeight: 600,
  },
  games: {
    fontSize: textSizeVars["--font-size-sm"],
    color: colorVars["--color-text-secondary"],
  },
  youRow: {
    backgroundColor: awbrnVars.markWash,
  },
  player: {
    display: "inline-flex",
    alignItems: "center",
    gap: "8px",
    minInlineSize: 0,
  },
  playerName: {
    minInlineSize: 0,
    overflow: "hidden",
    textOverflow: "ellipsis",
    whiteSpace: "nowrap",
    fontWeight: 700,
  },
});
