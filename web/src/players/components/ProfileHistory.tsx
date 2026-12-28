import { useSuspenseInfiniteQuery } from "@tanstack/react-query";
import { useId, useState } from "react";
import { bandList, FinishedBand } from "#/play/FinishedBand.tsx";
import { Button } from "#/ui/Button.tsx";
import { Banner } from "#/ui/Banner.tsx";
import { Sheet, SheetFoot, SheetHead } from "#/ui/Sheet.tsx";
import { playerHistoryQueryOptions } from "../players.queries.ts";
import { css } from "#styled/css";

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
        <h2 className={css({ textStyle: "h3" })} id={headingId}>
          History
        </h2>
      </SheetHead>
      <ul className={css(bandList.list)}>
        {shown.map((entry, index) => (
          <li
            key={entry.matchId}
            className={css(!isExpanded && index >= INLINE_ROWS_PHONE && styles.phoneHidden)}
          >
            <FinishedBand entry={entry} />
          </li>
        ))}
      </ul>
      {history.isFetchNextPageError ? (
        <Banner onRetry={showMore} title="More finished battles failed to load" />
      ) : null}
      {hasMore || hasMoreOnPhone ? (
        <div className={css(styles.more, !hasMore && styles.phoneOnly)}>
          <SheetFoot>
            <Button
              clickAction={showMore}
              isLoading={history.isFetchingNextPage}
              label="Show more"
              css={styles.moreKey}
            />
          </SheetFoot>
        </div>
      ) : null}
    </Sheet>
  );
}

const styles = {
  phoneHidden: css.raw({ display: { base: "list-item", _phone: "none" } }),
  more: css.raw({ display: "block" }),
  phoneOnly: css.raw({ display: { base: "none", _phone: "block" } }),
  moreKey: css.raw({ marginInline: "auto", inlineSize: { base: "auto", _phone: "100%" } }),
};
