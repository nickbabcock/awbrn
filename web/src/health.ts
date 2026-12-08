import { BUILD_ID } from "#/build_id.ts";
import { logFailure } from "#/server_log.ts";

/**
 * What an uptime monitor asks: is the worker answering, and with which build.
 *
 * It reads no session and renders nothing, so it is answered before the
 * router. `?deep=1` also asks the global database for `select 1`; that answer
 * is shared for `DB_CHECK_TTL_MS` within an isolate, so the check costs one
 * query per isolate per window however often it is asked. A database that
 * does not answer within `DB_PROBE_TIMEOUT_MS` counts as down, so a monitor
 * hears a 503 rather than timing out as though the worker were gone.
 */
export const HEALTH_PATH = "/api/health";

const DB_CHECK_TTL_MS = 10_000;
const DB_PROBE_TIMEOUT_MS = 3_000;

interface HealthOptions {
  now?: number;
  probeTimeoutMs?: number;
}

interface HealthBody {
  status: "ok" | "degraded";
  build: string;
  db?: "ok" | "unavailable";
}

/** The database answers each isolate has had lately, keyed by the binding. */
const dbChecks = new WeakMap<D1Database, { at: number; healthy: Promise<boolean> }>();

export function isHealthRequest(request: Request): boolean {
  if (request.method !== "GET" && request.method !== "HEAD") return false;
  return new URL(request.url).pathname === HEALTH_PATH;
}

export async function healthResponse(
  request: Request,
  db: D1Database,
  { now = Date.now(), probeTimeoutMs = DB_PROBE_TIMEOUT_MS }: HealthOptions = {},
): Promise<Response> {
  const body: HealthBody = { status: "ok", build: BUILD_ID };

  if (new URL(request.url).searchParams.get("deep") === "1") {
    const healthy = await checkDatabase(db, now, probeTimeoutMs);
    body.db = healthy ? "ok" : "unavailable";
    if (!healthy) body.status = "degraded";
  }

  return new Response(request.method === "HEAD" ? null : JSON.stringify(body), {
    status: body.status === "ok" ? 200 : 503,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
    },
  });
}

function checkDatabase(db: D1Database, now: number, timeoutMs: number): Promise<boolean> {
  const recent = dbChecks.get(db);
  if (recent !== undefined && now - recent.at < DB_CHECK_TTL_MS) {
    return recent.healthy;
  }

  const healthy = probeDatabase(db, timeoutMs);
  dbChecks.set(db, { at: now, healthy });
  return healthy;
}

/** Only that the probe failed is answered; why is logged, never sent. */
async function probeDatabase(db: D1Database, timeoutMs: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`the database did not answer within ${timeoutMs} ms`)),
      timeoutMs,
    );
  });
  try {
    await Promise.race([db.prepare("select 1").first(), timedOut]);
    return true;
  } catch (error) {
    logFailure("health.db_check_failed", {}, error);
    return false;
  } finally {
    clearTimeout(timer);
  }
}
