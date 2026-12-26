import { Banner } from "@astryxdesign/core/Banner";
import { Icon } from "@astryxdesign/core/Icon";
import type { EngineFailure } from "#/engine/game_runner.ts";
import { MatchNotice, TryAgainKey } from "#/matches/components/MatchFrame.tsx";
import type { MatchSocketStop } from "#/matches/match_protocol.ts";
import type { BoardFailure } from "#/matches/match_session_machine.ts";
import { Button } from "#/ui/Button.tsx";
import { IconRefresh } from "#/ui/icons.tsx";

/**
 * What the board pages say when the board they asked for fails: what went
 * wrong, and the way out of it where there is one. Each stays until its
 * cause clears: there is no close key.
 */

const ENGINE_FAILURE_WORDS: Record<EngineFailure, { title: string; description: string }> = {
  crashed: {
    title: "The game crashed",
    description: "Reload the page to start it again.",
  },
  unstarted: {
    title: "The game could not start",
    description: "Check your connection, then reload the page.",
  },
  noWebgl2: {
    title: "This browser cannot draw the board",
    description:
      "The board needs WebGL2. Turn on hardware acceleration in the browser's settings, or use another browser.",
  },
};

/**
 * The page's engine failed, and only a reload starts another. It takes the
 * place of what the page says of its board, which went with the engine.
 */
export function EngineFailedNotice({
  failure,
  lost,
}: {
  failure: EngineFailure;
  /** What the player had on the page that the reload does not bring back. */
  lost?: string;
}) {
  const { title, description } = ENGINE_FAILURE_WORDS[failure];
  return (
    <MatchNotice
      action={
        <Button
          icon={<Icon icon={IconRefresh} />}
          label="Reload page"
          onClick={() => window.location.reload()}
          variant="secondary"
        />
      }
      description={lost ? `${description} ${lost}` : description}
      title={title}
    />
  );
}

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

/** The match page's connection stopped for good. A stale page's stop is said by the site's new version. */
export function MatchStoppedNotice({
  stopped,
  onRetry,
}: {
  stopped: Exclude<MatchSocketStop, "stale">;
  onRetry: () => void;
}) {
  switch (stopped) {
    case "superseded":
      return (
        <MatchNotice
          action={<TryAgainKey onPress={onRetry} />}
          description="It was closed here because it is open in too many other tabs."
          title="The match is open elsewhere"
        />
      );
    case "failed":
      return (
        <MatchNotice
          action={<TryAgainKey onPress={onRetry} />}
          description="The page could not show the match's last update."
          title="The match stopped updating"
        />
      );
    case "crashed":
      return (
        <MatchNotice
          action={<TryAgainKey onPress={onRetry} />}
          description="It crashed, or could not load this match. The problem has been logged, and the orders already saved are kept."
          title="The game engine stopped"
        />
      );
    case "voided":
      return (
        <MatchNotice
          action={
            <Button
              icon={<Icon icon={IconRefresh} />}
              label="Reload"
              onClick={() => window.location.reload()}
              variant="secondary"
            />
          }
          description="A moderator voided this match, so it has ended and does not count. Reload the page to see it as it stood."
          title="This match was voided"
        />
      );
    default:
      return stopped satisfies never;
  }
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
