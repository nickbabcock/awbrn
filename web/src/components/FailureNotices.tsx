import { Banner } from "@astryxdesign/core/Banner";
import { MatchNotice, TryAgainKey } from "#/matches/components/MatchFrame.tsx";
import type { BoardFailure } from "#/matches/match_session_machine.ts";

/**
 * What the board pages say when the board they asked for fails: what went
 * wrong, and the way out of it where there is one. Each stays until its
 * cause clears: there is no close key.
 */

/**
 * The match page's board failed: it did not load, or it opened and the
 * match could not be set up on it. Try again loads the live match as it
 * stands in its place.
 */
export function BoardFailedNotice({
  failure,
  onRetry,
}: {
  failure: BoardFailure;
  onRetry: () => void;
}) {
  return failure.hasOpened ? (
    // The engine's words name the part of the match it could not set up,
    // which says nothing to a player: they are logged instead.
    <MatchNotice
      action={<TryAgainKey onPress={onRetry} />}
      description="Its position could not be set up on the board. Try again loads the match as it stands."
      title="The match could not be opened"
    />
  ) : (
    <MatchNotice
      action={<TryAgainKey onPress={onRetry} />}
      description={failure.words}
      title="The board could not be loaded"
    />
  );
}

/**
 * The replay page's archive could not be read, or a step through it could
 * not be taken. Try again reads the file again, or takes the step again,
 * where the page can.
 */
export function ReplayFailedNotice({ words, onRetry }: { words: string; onRetry?: () => void }) {
  return (
    <MatchNotice
      action={onRetry ? <TryAgainKey onPress={onRetry} /> : undefined}
      description={words}
      title="The replay could not be read"
    />
  );
}

/**
 * The planner's board did not load, or did not open on the planner's file.
 * Open the board asks for it again.
 */
export function PlannerNoBoardNotice({ words }: { words: string }) {
  return <Banner description={words} role="alert" status="error" title="No board" />;
}

/** Something the planner was asked to do failed. */
export function PlannerErrorNotice({ words }: { words: string }) {
  return <Banner description={words} role="alert" status="error" title="Planner error" />;
}
