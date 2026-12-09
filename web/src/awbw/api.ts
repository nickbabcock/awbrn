/** A lookup, and until when it is kept: for good once AWBW answered. */
interface CachedLookup {
  keepUntil: number;
  username: Promise<string | null>;
}

const usernameCache = new Map<number, CachedLookup>();

/** The longest a lookup waits on a busy answer's Retry-After before its one retry. */
const MAX_RETRY_WAIT_MS = 5_000;

/**
 * How long a lookup that got no answer is kept before the id is asked for
 * again. The replay page asks on every step of playback, so without this a
 * failing lookup would be sent again and again while AWBW is down.
 */
export const FAILED_LOOKUP_COOLDOWN_MS = 60_000;

interface UsernameResponse {
  userId: number;
  username: string | null;
}

type UsernameLookup =
  | { kind: "answered"; username: string | null }
  | { kind: "busy"; retryAfterMs: number }
  | { kind: "failed" };

/**
 * An AWBW player's username, or null when it cannot be had.
 *
 * A busy answer (429 or 503) is tried once more after the wait it asks for.
 * An answer from AWBW is kept for the life of the page. A lookup that got
 * none (busy, or AWBW down) is kept for a minute, so a seat that came back
 * nameless gets its name on a lookup after that, and not before.
 */
export function resolveAwbwUsername(userId: number): Promise<string | null> {
  const cached = usernameCache.get(userId);
  if (cached && Date.now() < cached.keepUntil) {
    return cached.username;
  }

  const entry: CachedLookup = { keepUntil: Infinity, username: Promise.resolve(null) };
  entry.username = (async () => {
    let lookup = await lookUpUsername(userId);
    if (lookup.kind === "busy") {
      const { retryAfterMs } = lookup;
      await new Promise((resolve) => setTimeout(resolve, retryAfterMs));
      lookup = await lookUpUsername(userId);
    }
    if (lookup.kind === "answered") return lookup.username;

    entry.keepUntil = Date.now() + FAILED_LOOKUP_COOLDOWN_MS;
    return null;
  })();

  usernameCache.set(userId, entry);
  return entry.username;
}

async function lookUpUsername(userId: number): Promise<UsernameLookup> {
  try {
    const response = await fetch(`/api/awbw/user/${userId}`);
    if (response.status === 429 || response.status === 503) {
      return { kind: "busy", retryAfterMs: retryAfterMs(response) };
    }
    if (!response.ok) {
      return { kind: "failed" };
    }

    const payload = (await response.json()) as UsernameResponse;
    return { kind: "answered", username: payload.userId === userId ? payload.username : null };
  } catch {
    return { kind: "failed" };
  }
}

function retryAfterMs(response: Response): number {
  const seconds = Number(response.headers.get("Retry-After") ?? "1");
  if (!Number.isFinite(seconds) || seconds < 0) return 1_000;
  return Math.min(seconds * 1_000, MAX_RETRY_WAIT_MS);
}
