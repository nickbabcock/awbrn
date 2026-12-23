import { Icon } from "@astryxdesign/core/Icon";
import { HStack } from "@astryxdesign/core/Stack";
import { useSuspenseInfiniteQuery } from "@tanstack/react-query";
import * as stylex from "@stylexjs/stylex";
import { useState } from "react";
import { useAppSession } from "#/auth/useAppSession.ts";
import { unitSpriteStyle } from "#/components/game_sprites.ts";
import { matchesBrowseQueryOptions } from "#/matches/matches.queries.ts";
import { bandList } from "#/play/FinishedBand.tsx";
import { boutGrid } from "#/play/Bout.tsx";
import { LobbyBout } from "#/play/LobbyBout.tsx";
import { Button } from "#/ui/Button.tsx";
import { RouterButton } from "#/ui/astryx-links.tsx";
import { EmptySheet, ProblemBanner } from "#/ui/EmptySheet.tsx";
import { IconPlus } from "#/ui/icons.tsx";
import { Page, PageHeader } from "#/ui/Page.tsx";

/** How many tiles the list shows before the fold. */
const ABOVE_FOLD_TILES = 6;

export function MatchesBrowsePage() {
  const browseQuery = useSuspenseInfiniteQuery(matchesBrowseQueryOptions());
  const session = useAppSession();
  const [paginationError, setPaginationError] = useState<string | null>(null);
  const lobbies = browseQuery.data.pages.flatMap((page) => page.matches);

  async function handleLoadMore(): Promise<void> {
    if (browseQuery.isFetchingNextPage || !browseQuery.hasNextPage) return;
    setPaginationError(null);
    try {
      await browseQuery.fetchNextPage();
    } catch (nextError) {
      setPaginationError(
        nextError instanceof Error ? nextError.message : "More lobbies failed to load",
      );
    }
  }

  return (
    <Page>
      <PageHeader title="Open lobbies" />

      {lobbies.length === 0 ? (
        <EmptySheet
          action={
            <RouterButton
              icon={<Icon icon={IconPlus} />}
              label="New match"
              to="/matches/new"
              variant="secondary"
            />
          }
          art={<EmptyArt />}
          title="Nobody is waiting"
        />
      ) : (
        <section aria-label="Open lobbies" {...stylex.props(boutGrid.grid, bandList.bleed)}>
          {lobbies.map((lobby, index) => (
            <LobbyBout
              isAboveFold={index < ABOVE_FOLD_TILES}
              key={lobby.matchId}
              lobby={lobby}
              viewerId={session?.user.id ?? null}
            />
          ))}
        </section>
      )}

      {paginationError ? (
        <ProblemBanner
          action={<Button clickAction={handleLoadMore} label="Retry" size="sm" />}
          title="More lobbies failed to load"
        />
      ) : null}

      {lobbies.length > 0 && browseQuery.hasNextPage ? (
        <HStack justify="center">
          <Button
            clickAction={handleLoadMore}
            isLoading={browseQuery.isFetchingNextPage}
            label="Load more"
          />
        </HStack>
      ) : null}
    </Page>
  );
}

/** Two infantry, facing off over an empty list. */
function EmptyArt() {
  const left = unitSpriteStyle("infantry", "os", 2);
  const right = unitSpriteStyle("infantry", "bm", 2);
  return (
    <HStack as="span" aria-hidden="true" xstyle={styles.art}>
      {/* Crops of the sprite atlas, placed by an inline style object that no
          Astryx component takes. */}
      {left ? <span style={left} /> : null}
      {right ? <span style={right} /> : null}
    </HStack>
  );
}

const styles = stylex.create({
  art: {
    display: "flex",
    gap: "4px",
  },
});
