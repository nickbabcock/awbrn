import { env } from "cloudflare:workers";
import { resolveActor } from "#/auth/actor.server.ts";
import { getRequestSession } from "#/auth/auth.server.ts";
import { COMPLETED_MATCH_PHASE } from "./match_history.ts";
import { matchIdSchema } from "./match_id.ts";
import { canViewMatch, isOpenToWatch } from "./match_visibility.ts";
import { getMatchReadAccess } from "./matches.server.ts";
import {
  getMatchReplayResponse,
  isMatchReplayDownload,
  matchReplayJoinSlug,
  replayNotFound,
} from "./replay_archive.ts";

/**
 * Serve a match's archive to whoever may read the match.
 *
 * The archive holds everything its page does and more: every seat's moves,
 * fog or not. So it is read under the page's own rule, `canViewMatch`, and a
 * private match's archive is refused to a viewer the page would refuse.
 *
 * Only a finished match is served. The archive is written as a match ends, so
 * there is none before then, and a fogged board's hidden moves are never
 * readable while they still matter.
 */
export async function serveMatchReplay(request: Request, matchIdParam: string): Promise<Response> {
  // A malformed id names no match, so it is not found rather than an error.
  const parsed = matchIdSchema.safeParse(matchIdParam);
  if (!parsed.success) {
    return replayNotFound();
  }
  const matchId = parsed.data;

  const match = await getMatchReadAccess(matchId);
  if (match === null || match.phase !== COMPLETED_MATCH_PHASE) {
    return replayNotFound();
  }

  const url = new URL(request.url);
  const audience = isOpenToWatch(match) ? "public" : "private";
  if (audience === "private") {
    // The session says whether the viewer holds a seat; the actor, read from
    // the database, whether a moderator's grant reaches past that. A ban
    // takes away the grant and leaves the seat, as on the match's page.
    const session = await getRequestSession(request);
    const actor = session ? await resolveActor(request) : null;
    if (!canViewMatch(match, session?.user.id ?? null, matchReplayJoinSlug(url), actor)) {
      return replayNotFound();
    }
  }

  return getMatchReplayResponse(env.CONTENT, matchId, {
    asAttachment: isMatchReplayDownload(url),
    audience,
  });
}
