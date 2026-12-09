import { createFileRoute, notFound } from "@tanstack/react-router";
import { viewerActor } from "#/auth/actor.ts";
import { sessionQueryOptions } from "#/auth/auth.queries.ts";
import { mayOpenModerationConsole } from "#/moderation/console_access.ts";
import { moderationKeys } from "#/moderation/moderation.keys.ts";
import {
  moderationLogPagesQueryOptions,
  moderationLogQueryOptions,
  moderationMatchQueryOptions,
  moderationPlayerQueryOptions,
  moderationPlayersQueryOptions,
  moderationRecordQueryOptions,
} from "#/moderation/moderation.queries.ts";
import {
  MODERATION_LOOKUP_MAX_LENGTH,
  MODERATION_PLAYER_QUERY_MAX_LENGTH,
} from "#/moderation/schemas.ts";
import {
  lookupOf,
  ModerationPage,
  RECENT_LOG_LIMIT,
  type ModerationSearch,
} from "#/moderation/screens/ModerationPage.tsx";

function searchText(value: unknown, maxLength = MODERATION_PLAYER_QUERY_MAX_LENGTH) {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim().slice(0, maxLength);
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
    // A pasted link is read whole; the lookup cuts searched text to its limit.
    q: searchText(search.q, MODERATION_LOOKUP_MAX_LENGTH),
    player: searchText(search.player),
    view: search.view === "log" ? "log" : undefined,
    by: searchText(search.by),
  }),
  loaderDeps: ({ search }) => ({
    q: search.q ?? null,
    player: search.player ?? null,
    view: search.view ?? null,
    by: search.by ?? null,
  }),
  loader: async ({ context, deps }) => {
    const session = await context.queryClient.ensureQueryData(sessionQueryOptions());
    if (!mayOpenModerationConsole(viewerActor(session))) throw notFound();

    const { queryClient } = context;
    const lookup = deps.q ? lookupOf(deps.q) : null;
    // A read that fails here is the screen's to report, so it does not fail the page.
    const reads: Promise<unknown>[] =
      deps.view === "log"
        ? [queryClient.ensureInfiniteQueryData(moderationLogPagesQueryOptions(deps.by))]
        : [
            lookup?.kind === "match"
              ? queryClient.ensureQueryData(moderationMatchQueryOptions(lookup.id))
              : lookup?.kind === "player"
                ? queryClient.ensureQueryData(moderationPlayerQueryOptions(lookup.id))
                : lookup?.kind === "text"
                  ? queryClient.ensureQueryData(moderationPlayersQueryOptions(lookup.text))
                  : null,
            deps.player
              ? Promise.all([
                  queryClient.ensureQueryData(moderationPlayerQueryOptions(deps.player)),
                  queryClient.ensureQueryData(moderationRecordQueryOptions(deps.player)),
                ])
              : null,
            deps.q === null && deps.player === null
              ? queryClient.ensureQueryData(moderationLogQueryOptions({ limit: RECENT_LOG_LIMIT }))
              : null,
          ].filter((read) => read !== null);
    await Promise.all(reads.map((read) => read.catch(() => undefined)));
    // Nor is a failed read sent down with the page: a refusal such as a 404
    // does not survive the trip, and the page would fail on it. The screen
    // asks again in the browser and reports what it is told.
    queryClient.removeQueries({
      queryKey: moderationKeys.all,
      predicate: (query) => query.state.status === "error",
    });
  },
  component: ModerationRoute,
});

function ModerationRoute() {
  return <ModerationPage search={Route.useSearch()} />;
}
