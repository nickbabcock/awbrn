import { Heading } from "@astryxdesign/core/Heading";
import { HStack } from "@astryxdesign/core/Stack";
import { useSuspenseInfiniteQuery } from "@tanstack/react-query";
import * as stylex from "@stylexjs/stylex";
import { useId, useState } from "react";
import { bandList, FinishedBand } from "#/play/FinishedBand.tsx";
import { headingLooks } from "#/play/headings.ts";
import { Button } from "#/ui/Button.tsx";
import { ProblemBanner } from "#/ui/EmptySheet.tsx";
import { pageLayout } from "#/ui/pageLayout.stylex.ts";
import { Sheet, SheetFoot, SheetHead } from "#/ui/Sheet.tsx";
import { playerHistoryQueryOptions } from "../players.queries.ts";

/** Rows the profile shows before Show more: fewer on a phone, so COs stay in reach. */
const INLINE_ROWS = 8;
const INLINE_ROWS_PHONE = 4;

/** The player's finished matches, newest first. */
export function ProfileHistory({ userId }: { userId: string }) {
  const headingId = useId();
  const history = useSuspenseInfiniteQuery(playerHistoryQueryOptions(userId));
  const [isExpanded, setIsExpanded] = useState(false);
  const entries = history.data.pages.flatMap((page) => page.matches);
  const shown = isExpanded ? entries : entries.slice(0, INLINE_ROWS);
  const hasMore = history.hasNextPage || (!isExpanded && entries.length > INLINE_ROWS);
  const hasMoreOnPhone = !isExpanded && entries.length > INLINE_ROWS_PHONE;

  // The first press shows the rest of the page already loaded; later ones load the next.
  async function showMore() {
    if (!isExpanded) {
      setIsExpanded(true);
      return;
    }
    if (history.hasNextPage && !history.isFetchingNextPage) await history.fetchNextPage();
  }

  return (
    <Sheet aria-labelledby={headingId}>
      <SheetHead>
        <Heading id={headingId} level={2} xstyle={headingLooks.title}>
          History
        </Heading>
      </SheetHead>
      <ul {...stylex.props(bandList.list)}>
        {shown.map((entry, index) => (
          <li
            key={entry.matchId}
            {...stylex.props(!isExpanded && index >= INLINE_ROWS_PHONE && styles.phoneHidden)}
          >
            <FinishedBand entry={entry} />
          </li>
        ))}
      </ul>
      {history.isFetchNextPageError ? (
        <ProblemBanner
          action={<Button clickAction={showMore} label="Retry" size="sm" />}
          title="More finished battles failed to load"
        />
      ) : null}
      {hasMore || hasMoreOnPhone ? (
        <HStack xstyle={[styles.more, !hasMore && styles.phoneOnly]}>
          <SheetFoot>
            <Button
              clickAction={showMore}
              isLoading={history.isFetchingNextPage}
              label="Show more"
              xstyle={styles.moreKey}
            />
          </SheetFoot>
        </HStack>
      ) : null}
    </Sheet>
  );
}

const styles = stylex.create({
  phoneHidden: {
    display: {
      default: "list-item",
      [pageLayout.phoneMedia]: "none",
    },
  },
  more: {
    display: "block",
  },
  phoneOnly: {
    display: {
      default: "none",
      [pageLayout.phoneMedia]: "block",
    },
  },
  moreKey: {
    marginInline: "auto",
    inlineSize: {
      default: "auto",
      [pageLayout.phoneMedia]: "100%",
    },
  },
});
