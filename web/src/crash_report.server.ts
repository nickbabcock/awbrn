import { env } from "cloudflare:workers";
import { z } from "zod";
import { requestActorKey, requireRateLimit } from "#/rate_limit.ts";
import { logFailure } from "#/server_log.ts";
import { CRASH_EVENTS, CRASH_MESSAGE_MAX, CRASH_STACK_MAX } from "./crash_report.ts";

const crashReportSchema = z.object({
  event: z.enum(CRASH_EVENTS),
  message: z.string().max(CRASH_MESSAGE_MAX),
  stack: z.string().max(CRASH_STACK_MAX).optional(),
  page: z.string().max(100),
  build: z.string().max(200),
});

/**
 * Log a crash a browser reports. Anyone can send one, signed in or not, so what
 * it says is a claim: it is limited, cut to size, and only ever logged.
 */
export async function recordCrash(request: Request): Promise<Response> {
  // A page of another site cannot send this type without asking first.
  if (request.headers.get("Content-Type") !== "application/json") {
    return new Response(null, { status: 415 });
  }
  try {
    await requireRateLimit(env.CRASH_REPORT_RATE_LIMITER, requestActorKey(request));
  } catch (refused) {
    if (refused instanceof Response) return refused;
    throw refused;
  }

  const parsed = crashReportSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return new Response(null, { status: 400 });

  const { event, message, stack, ...fields } = parsed.data;
  // Not a refusal: the browser's own error, put together again for the log.
  const error = new Error(message);
  error.stack = stack;
  const browser = request.headers.get("User-Agent")?.slice(0, 200);
  logFailure(event, { ...fields, browser }, error);
  return new Response(null, { status: 204 });
}
