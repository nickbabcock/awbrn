import { useSuspenseQuery } from "@tanstack/react-query";
import * as stylex from "@stylexjs/stylex";
import { useMemo } from "react";
import { useAppSession } from "#/auth/useAppSession.ts";
import { myMatchesQueryOptions } from "#/matches/matches.queries.ts";
import { bandList } from "#/play/FinishedBand.tsx";
import { boutGrid, MatchBout } from "#/play/Bout.tsx";
import { orderMatchRows } from "#/play/match_rows.ts";
import { ROW_PREFETCH } from "#/play/prefetch_rows.ts";
import { useListNow, useRankedMatches } from "#/play/useRankedMatches.ts";
import { RouterButton } from "#/ui/astryx-links.tsx";
import { EmptySheet } from "#/ui/EmptySheet.tsx";
import { Page, PageHeader } from "#/ui/Page.tsx";

/** The matches that wait on the viewer first; the rest stand back. */
export function MyMatchesPage() {
  const { data } = useSuspenseQuery(myMatchesQueryOptions());
  const session = useAppSession();
  const { confirmDeadlines, rankedMaps } = useRankedMatches(session !== null);
  const rows = useMemo(
    () => orderMatchRows(data.matches, confirmDeadlines, rankedMaps),
    [confirmDeadlines, data.matches, rankedMaps],
  );
  // The turn deadlines are read against a clock that is running, not against
  // the moment the page loaded.
  const now = useListNow(rows.map((row) => row.deadlineAt));

  return (
    <Page>
      <PageHeader title="My games" />
      {rows.length === 0 ? (
        <EmptySheet
          action={<RouterButton label="Pick a fight" to="/" variant="primary" />}
          title="No games yet"
        />
      ) : (
        <section aria-label="Ongoing" {...stylex.props(boutGrid.grid, bandList.bleed)}>
          {rows.map((row, index) => (
            // The loader brings the leading rows' records, so their pictures
            // load with the page rather than as they scroll in.
            <MatchBout
              isAboveFold={index < ROW_PREFETCH}
              key={row.match.matchId}
              now={now}
              row={row}
            />
          ))}
        </section>
      )}
    </Page>
  );
}
