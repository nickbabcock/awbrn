import { z } from "zod";
import { matchSetupSchema, type MatchSetup } from "./schemas";

/**
 * How long an archive anyone may watch is kept by a browser or a shared cache.
 *
 * The bytes never change once written, so the only reason for an expiry at all
 * is that whether they may be served can: a moderator taking a match down, or
 * an account's erasure, has to reach copies already handed out. A day bounds
 * that. The day after it is served stale while it is checked again, so a reader
 * who comes back to a match does not wait on the check.
 */
export const PUBLIC_REPLAY_CACHE_CONTROL = "public, max-age=86400, stale-while-revalidate=86400";
/**
 * A private match's archive is answered for the viewer who asked, so nothing
 * keeps it: not a shared cache, and not a browser that may be signed into
 * another account, or out of every account, by the next time it is opened.
 */
export const PRIVATE_REPLAY_CACHE_CONTROL = "private, no-store";
/** Marks a request for the archive as a file rather than as a document. */
const REPLAY_DOWNLOAD_PARAM = "download";
/** Carries a private match's join slug, the invite link's key, to its archive. */
const REPLAY_JOIN_PARAM = "join";

/** Who an archive is served to, which decides whether it may be kept. */
export type ReplayAudience = "public" | "private";

/**
 * A stored match archive: the setup the match started from, and every action
 * that was taken in it.
 *
 * The actions stay unvalidated here. They are the engine's own action events,
 * and the engine is the only thing that can read them; a schema restated on
 * this side would be a second, weaker copy of the rules the spec already owns.
 */
export const matchReplaySchema = z.object({
  version: z.literal(1),
  setup: matchSetupSchema,
  actions: z.array(z.unknown()),
});

export type MatchReplay = z.input<typeof matchReplaySchema>;

export function matchReplayKey(matchId: string): string {
  return `replays/${matchId}.json`;
}

/**
 * The path the archive is served from, for reading it in the page.
 *
 * A private match's archive is refused to a viewer who takes no part in it
 * unless they hold its join slug, as its page is, so the slug the page was
 * opened with goes along.
 */
export function matchReplayPath(matchId: string, joinSlug: string | null = null): string {
  return replayPath(matchId, { [REPLAY_JOIN_PARAM]: joinSlug });
}

/**
 * The same archive, asked for as a file to keep.
 *
 * The query is what separates the two: the plain path stays a cacheable
 * document the page can read, and this one carries the disposition that names
 * the saved file.
 */
export function matchReplayDownloadPath(matchId: string, joinSlug: string | null = null): string {
  return replayPath(matchId, { [REPLAY_DOWNLOAD_PARAM]: "1", [REPLAY_JOIN_PARAM]: joinSlug });
}

function replayPath(matchId: string, params: Record<string, string | null>): string {
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== null) query.set(key, value);
  }
  const search = query.toString();
  return search === "" ? `/replays/${matchId}.json` : `/replays/${matchId}.json?${search}`;
}

/** Whether a request asked for the archive as a file to keep. */
export function isMatchReplayDownload(url: URL): boolean {
  return url.searchParams.get(REPLAY_DOWNLOAD_PARAM) === "1";
}

/** The join slug a request for a private match's archive carried, if any. */
export function matchReplayJoinSlug(url: URL): string | null {
  return url.searchParams.get(REPLAY_JOIN_PARAM) || null;
}

/** The name a downloaded archive is saved under. */
export function matchReplayFileName(matchId: string): string {
  return `awbrn-replay-${matchId}.json`;
}

/**
 * Read a served archive as the bytes the engine parses.
 *
 * The engine holds the only reader an archive has, and it reads the file
 * rather than a decoded copy of it, so the bytes go across untouched. Decoding
 * them here to hand over an object would mean re-encoding them on the other
 * side, and the archive of a long match is the largest thing the page loads.
 *
 * A file that is not an archive at all is still worth catching here, where
 * there is a page to say so on: `parseMatchReplay` reads the same bytes when
 * the engine refuses them, so the reader is told which of the two went wrong.
 */
export async function fetchMatchReplayBytes(
  matchId: string,
  joinSlug: string | null = null,
  fetchImpl: typeof fetch = fetch,
): Promise<Uint8Array> {
  const response = await fetchImpl(matchReplayPath(matchId, joinSlug));
  if (!response.ok) {
    throw new Error(replayFetchFailure(response.status));
  }

  return new Uint8Array(await response.arrayBuffer());
}

/** Why a served archive could not be read, in the reader's own terms. */
export function replayFetchFailure(status: number): string {
  return status === 404
    ? "this match has no stored replay"
    : `the replay could not be read (${status})`;
}

/**
 * Read a served archive and check it.
 *
 * This is the step playback starts from: it turns the file into a `MatchSetup`
 * the engine can be started with and the action log to feed it, both measured
 * against the schemas the server wrote them with.
 */
export async function fetchMatchReplay(
  matchId: string,
  fetchImpl: typeof fetch = fetch,
): Promise<MatchReplay> {
  const response = await fetchImpl(matchReplayPath(matchId));
  if (!response.ok) {
    throw new Error(replayFetchFailure(response.status));
  }

  return parseMatchReplay(await response.json());
}

/** Check a decoded archive. Throws with the first failing field. */
export function parseMatchReplay(value: unknown): MatchReplay {
  const result = matchReplaySchema.safeParse(value);
  if (!result.success) {
    const issue = result.error.issues[0];
    const path = issue?.path.join(".");
    throw new Error(`the replay file is not a valid AWBRN archive${path ? ` (${path})` : ""}`);
  }

  return result.data;
}

export async function uploadMatchReplay(
  bucket: R2Bucket,
  setup: MatchSetup,
  actions: unknown[],
): Promise<void> {
  const replay: MatchReplay = { version: 1, setup, actions };
  await bucket.put(matchReplayKey(setup.matchId), JSON.stringify(replay), {
    // No cache rule is stored with it: whether it may be kept depends on
    // who may read the match, which the route decides for each request.
    httpMetadata: { contentType: "application/json; charset=utf-8" },
  });
}

/** Whether an archive was stored for each of these matches. */
export async function matchReplaysExist(
  bucket: R2Bucket,
  matchIds: readonly string[],
): Promise<Set<string>> {
  const found = await Promise.all(
    matchIds.map(async (matchId) => {
      const head = await bucket.head(matchReplayKey(matchId));
      return head === null ? null : matchId;
    }),
  );

  return new Set(found.filter((matchId): matchId is string => matchId !== null));
}

/**
 * The answer for an archive that is missing, or that this viewer may not read.
 *
 * The two are not told apart, as a private match's page is not: a refusal
 * would confirm the match exists. Neither is kept, because either can change:
 * a match that is still being played has its archive written when it ends,
 * and a viewer who signs in may be one of its players.
 */
export function replayNotFound(): Response {
  return new Response("Replay not found", {
    status: 404,
    headers: { "Cache-Control": "no-store" },
  });
}

export async function getMatchReplayResponse(
  bucket: R2Bucket,
  matchId: string,
  {
    asAttachment = false,
    audience = "private",
  }: { asAttachment?: boolean; audience?: ReplayAudience } = {},
): Promise<Response> {
  const replay = await bucket.get(matchReplayKey(matchId));
  if (replay === null) {
    return replayNotFound();
  }

  const headers = new Headers();
  replay.writeHttpMetadata(headers);
  if (audience === "public") {
    headers.set("Cache-Control", PUBLIC_REPLAY_CACHE_CONTROL);
  } else {
    headers.set("Cache-Control", PRIVATE_REPLAY_CACHE_CONTROL);
    headers.set("Vary", "Cookie");
  }
  headers.set("ETag", replay.httpEtag);
  if (asAttachment) {
    headers.set("Content-Disposition", `attachment; filename="${matchReplayFileName(matchId)}"`);
  }
  return new Response(replay.body, { headers });
}
