import { createFileRoute, notFound } from "@tanstack/react-router";
import { viewerActor } from "#/auth/actor.ts";
import { sessionQueryOptions } from "#/auth/auth.queries.ts";
import { mayOpenModerationConsole } from "#/moderation/console_access.ts";
import {
  moderationLogQueryOptions,
  moderationPlayerQueryOptions,
  moderationPlayersQueryOptions,
} from "#/moderation/moderation.queries.ts";
import { MODERATION_PLAYER_QUERY_MAX_LENGTH } from "#/moderation/schemas.ts";
import { ModerationPage, RECENT_LOG_LIMIT } from "#/moderation/screens/ModerationPage.tsx";

type ModerationSearch = {
  /** The text the player lookup ran on. */
  q?: string;
  /** The id of the player whose case is open. */
  player?: string;
};

function searchText(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim().slice(0, MODERATION_PLAYER_QUERY_MAX_LENGTH);
  return trimmed.length > 0 ? trimmed : undefined;
}

/**
 * The moderation console, for staff.
 *
 * Anybody else is answered as if there were no page here. That is only the
 * screen: every server function behind it asks for the role again.
 */
export const Route = createFileRoute("/moderation")({
  validateSearch: (search: Record<string, unknown>): ModerationSearch => ({
    q: searchText(search.q),
    player: searchText(search.player),
  }),
  loaderDeps: ({ search }) => ({ q: search.q ?? null, player: search.player ?? null }),
  loader: async ({ context, deps }) => {
    const session = await context.queryClient.ensureQueryData(sessionQueryOptions());
    if (!mayOpenModerationConsole(viewerActor(session))) throw notFound();

    // A read that fails here is the screen's to report, so it does not fail the page.
    await Promise.all([
      deps.q
        ? context.queryClient
            .ensureQueryData(moderationPlayersQueryOptions(deps.q))
            .catch(() => undefined)
        : null,
      deps.player
        ? context.queryClient
            .ensureQueryData(moderationPlayerQueryOptions(deps.player))
            .catch(() => undefined)
        : context.queryClient
            .ensureQueryData(moderationLogQueryOptions({ limit: RECENT_LOG_LIMIT }))
            .catch(() => undefined),
    ]);
  },
  component: ModerationRoute,
});

function ModerationRoute() {
  const search = Route.useSearch();
  return <ModerationPage player={search.player ?? null} query={search.q ?? null} />;
}
