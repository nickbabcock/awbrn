import { useSuspenseInfiniteQuery } from "@tanstack/react-query";
import { myCompletedMatchesQueryOptions } from "#/matches/matches.queries.ts";
import { bandList, FinishedBand } from "#/play/FinishedBand.tsx";
import { Button } from "#/ui/Button.tsx";
import { Banner } from "#/ui/Banner.tsx";
import { EmptySheet } from "#/ui/EmptySheet.tsx";
import { Page, PageHeader } from "#/ui/Page.tsx";
import { css } from "#styled/css";
import { HStack } from "#styled/jsx";

export function MatchHistoryPage() {
  const historyQuery = useSuspenseInfiniteQuery(myCompletedMatchesQueryOptions());
  const matches = historyQuery.data.pages.flatMap((page) => page.matches);

  async function handleLoadMore(): Promise<void> {
    if (historyQuery.isFetchingNextPage || !historyQuery.hasNextPage) return;
    await historyQuery.fetchNextPage();
  }

  return (
    <Page>
      <PageHeader title="My games" />

      {matches.length === 0 ? (
        <EmptySheet title="No finished battles yet" />
      ) : (
        <ul aria-label="History" className={css(bandList.list, bandList.bleed)}>
          {matches.map((entry) => (
            <li key={entry.matchId}>
              <FinishedBand entry={entry} />
            </li>
          ))}
        </ul>
      )}

      {historyQuery.isFetchNextPageError ? (
        <Banner onRetry={handleLoadMore} title="More finished battles failed to load" />
      ) : null}

      {matches.length > 0 && historyQuery.hasNextPage ? (
        <HStack justify="center">
          <Button
            clickAction={handleLoadMore}
            isLoading={historyQuery.isFetchingNextPage}
            label="Load more"
          />
        </HStack>
      ) : null}
    </Page>
  );
}
