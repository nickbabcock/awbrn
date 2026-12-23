import { env } from "cloudflare:workers";
import { and, eq, inArray } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import { getRequestSession } from "#/auth/auth.server.ts";
import { signedOutUpgrade } from "#/auth/socket_session.ts";
import { BUILD_ID, unnamedBuildUpgrade } from "#/build_id.ts";
import { matches } from "#/db/global.ts";
import { requireRateLimit } from "#/rate_limit.ts";
import { matchIdSchema } from "./match_id.ts";
import { getMatchStub } from "./match_service.ts";
import type { MatchPhase } from "./schemas.ts";

/** The phases of a match whose durable object holds a board. */
const BOARD_PHASES: MatchPhase[] = ["active", "completed"];

/**
 * Hand a match socket to the match's durable object, or refuse it here.
 *
 * Naming a durable object is what creates it, storage and all, so nothing
 * reaches one that could not open a board on it: the request has to come from
 * somebody signed in, name an id of the shape the site hands out, and name a
 * match that exists and has started. Who may watch is the durable object's
 * question, because it is the one that knows who holds a seat.
 *
 * Upgrades are limited per user before any match is looked up, so the limit
 * answers the same whether the match exists or not, and a refused caller
 * cannot spend database reads on guesses. A page that names no build is
 * refused before any of it; `host` is the build this worker runs. One that
 * names another build is the durable object's to tell.
 */
export async function forwardMatchSocket(
  request: Request,
  matchId: string | undefined,
  host = BUILD_ID,
): Promise<Response> {
  const unnamed = unnamedBuildUpgrade(host, request);
  if (unnamed !== null) return unnamed;

  const parsed = matchIdSchema.safeParse(matchId);
  if (!parsed.success) {
    return new Response("Invalid match ID", { status: 400 });
  }

  const session = await getRequestSession(request);
  if (!session) {
    return signedOutUpgrade();
  }

  try {
    await requireRateLimit(env.WS_UPGRADE_RATE_LIMITER, `user:${session.user.id}`, 10);
  } catch (response) {
    if (response instanceof Response) return response;
    throw response;
  }

  const row = await drizzle(env.DB)
    .select({ id: matches.id })
    .from(matches)
    .where(and(eq(matches.id, parsed.data), inArray(matches.phase, BOARD_PHASES)))
    .get();
  if (!row) {
    return new Response("match not found", { status: 404 });
  }

  return getMatchStub(parsed.data).fetch(request);
}
