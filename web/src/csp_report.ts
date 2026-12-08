/**
 * The endpoint browsers send content policy violations to (see
 * src/security_headers.ts). Each report is logged as one short line, so the
 * site's owner can watch what the page's policy would block before enforcing
 * it.
 *
 * Reports are written by whoever sends them, so a line keeps only the parts of
 * a report that say what was blocked and where: directive names, schemes,
 * origins and paths, line numbers. Query strings and fragments (a lobby's join
 * slug), script samples (which can quote the page's own data) and the
 * sender's address or browser are never logged.
 */

/**
 * The types browsers send reports as: `report-uri`'s and the Reporting API's.
 * Neither is a type a page may send to another site without a preflight, which
 * this endpoint never answers, so another site cannot make its visitors' browsers
 * post made-up reports here.
 */
export const CSP_REPORT_CONTENT_TYPES = ["application/csp-report", "application/reports+json"];

/** The largest report body read; a browser's batch of reports is far smaller. */
export const CSP_REPORT_MAX_BYTES = 16 * 1024;

/** The most violations logged from one request. */
export const CSP_REPORT_MAX_LOGGED = 5;

const MAX_FIELD_LENGTH = 200;

/** One violation, as it is logged. */
export interface CspViolation {
  directive: string;
  blocked: string;
  document: string;
  source?: string;
  line?: number;
  column?: number;
  disposition?: string;
}

/**
 * The answer to one report request. `log` receives each violation kept, and
 * `allow` says whether this sender may be heard (a rate limit).
 */
export async function handleCspReport(
  request: Request,
  { allow, log }: { allow: () => Promise<boolean>; log: (violation: CspViolation) => void },
): Promise<Response> {
  const mediaType = (request.headers.get("Content-Type") ?? "").split(";")[0]?.trim().toLowerCase();
  if (!mediaType || !CSP_REPORT_CONTENT_TYPES.includes(mediaType)) {
    return new Response(null, { status: 415 });
  }

  const declaredLength = Number(request.headers.get("Content-Length") ?? 0);
  if (declaredLength > CSP_REPORT_MAX_BYTES) {
    return new Response(null, { status: 413 });
  }

  if (!(await allow())) {
    return new Response(null, { status: 429, headers: { "Retry-After": "60" } });
  }

  const text = await readCapped(request, CSP_REPORT_MAX_BYTES);
  if (text === null) return new Response(null, { status: 413 });

  let payload: unknown;
  try {
    payload = JSON.parse(text);
  } catch {
    return new Response(null, { status: 400 });
  }

  for (const violation of parseCspReports(payload).slice(0, CSP_REPORT_MAX_LOGGED)) {
    log(violation);
  }
  return new Response(null, { status: 204 });
}

/**
 * The violations in a report body: `report-uri`'s `{"csp-report": {...}}`, or
 * the Reporting API's array of reports, of which only `csp-violation` ones are
 * read. Anything else yields nothing.
 */
export function parseCspReports(payload: unknown): CspViolation[] {
  if (Array.isArray(payload)) {
    const violations: CspViolation[] = [];
    for (const report of payload) {
      if (!isRecord(report) || report.type !== "csp-violation" || !isRecord(report.body)) continue;
      const body = report.body;
      violations.push(
        violation({
          directive: body.effectiveDirective,
          blocked: body.blockedURL,
          document: body.documentURL,
          source: body.sourceFile,
          line: body.lineNumber,
          column: body.columnNumber,
          disposition: body.disposition,
        }),
      );
    }
    return violations;
  }

  if (isRecord(payload) && isRecord(payload["csp-report"])) {
    const body = payload["csp-report"];
    return [
      violation({
        directive: body["effective-directive"] ?? body["violated-directive"],
        blocked: body["blocked-uri"],
        document: body["document-uri"],
        source: body["source-file"],
        line: body["line-number"],
        column: body["column-number"],
        disposition: body.disposition,
      }),
    ];
  }

  return [];
}

function violation(fields: Record<keyof CspViolation, unknown>): CspViolation {
  const result: CspViolation = {
    directive: directiveName(fields.directive),
    blocked: blockedResource(fields.blocked),
    document: location(fields.document) ?? "unknown",
  };
  const source = location(fields.source);
  if (source) result.source = source;
  const line = position(fields.line);
  if (line !== undefined) result.line = line;
  const column = position(fields.column);
  if (column !== undefined) result.column = column;
  if (fields.disposition === "enforce" || fields.disposition === "report") {
    result.disposition = fields.disposition;
  }
  return result;
}

/** A directive's name, such as `script-src-elem`; a full directive keeps only its name. */
function directiveName(value: unknown): string {
  if (typeof value !== "string") return "unknown";
  const name = value.trim().split(/\s+/)[0]?.toLowerCase() ?? "";
  return /^[a-z-]{1,40}$/.test(name) ? name : "unknown";
}

/**
 * What was blocked: a keyword the browser reports (`inline`, `eval`,
 * `wasm-eval`), or where it came from.
 */
function blockedResource(value: unknown): string {
  if (typeof value !== "string" || value === "") return "unknown";
  if (/^[a-z-]{1,40}$/.test(value)) return value;
  return location(value) ?? "unknown";
}

/**
 * Where a resource is, without anything that could identify whoever loaded
 * it: an http(s) or socket address's origin and path, and only the scheme of
 * anything else (data:, blob:, an extension's).
 */
function location(value: unknown): string | undefined {
  if (typeof value !== "string" || value === "") return undefined;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return undefined;
  }
  if (!["http:", "https:", "ws:", "wss:"].includes(url.protocol)) {
    return /^[a-z][a-z0-9+.-]{0,30}:$/.test(url.protocol) ? url.protocol : undefined;
  }
  return `${url.origin}${url.pathname}`.slice(0, MAX_FIELD_LENGTH);
}

function position(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The request's body as text, or null once it passes `maxBytes`. */
async function readCapped(request: Request, maxBytes: number): Promise<string | null> {
  if (!request.body) return "";
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    length += value.byteLength;
    if (length > maxBytes) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(bytes);
}
