import { describe, expect, it } from "vitest";
import {
  CSP_REPORT_MAX_BYTES,
  CSP_REPORT_MAX_LOGGED,
  type CspViolation,
  handleCspReport,
  parseCspReports,
} from "./csp_report.ts";

/** What `report-uri` sends (Chrome, Firefox, Safari). */
const reportUriBody = {
  "csp-report": {
    "document-uri": "https://awbrn.example/matches/abc123?join=secret-slug#seat",
    referrer: "https://awbrn.example/",
    "violated-directive": "script-src-elem",
    "effective-directive": "script-src-elem",
    "original-policy": "default-src 'self'; script-src 'self' 'nonce-abc'",
    disposition: "report",
    "blocked-uri": "inline",
    "line-number": 12,
    "column-number": 34,
    "source-file": "https://awbrn.example/assets/index-abc.js?v=1",
    "status-code": 200,
    "script-sample": "window.session = {email: 'player@example.com'}",
  },
};

/** What the Reporting API sends: a batch of reports of several kinds. */
const reportingApiBody = [
  {
    type: "csp-violation",
    age: 10,
    url: "https://awbrn.example/replay",
    user_agent: "Mozilla/5.0 (X11; Linux x86_64)",
    body: {
      documentURL: "https://awbrn.example/replay?game=1",
      effectiveDirective: "img-src",
      blockedURL: "https://tracker.example/pixel.gif?user=42",
      disposition: "enforce",
      originalPolicy: "img-src 'self'",
      sample: "",
      statusCode: 200,
      lineNumber: 1,
      columnNumber: 2,
    },
  },
  { type: "deprecation", body: { id: "x" } },
];

function reportRequest(body: string, headers: Record<string, string> = {}) {
  return new Request("https://awbrn.example/api/csp-report", {
    method: "POST",
    headers: { "Content-Type": "application/csp-report", ...headers },
    body,
  });
}

async function send(request: Request, allowed = true) {
  const logged: CspViolation[] = [];
  const response = await handleCspReport(request, {
    allow: async () => allowed,
    log: (violation) => logged.push(violation),
  });
  return { response, logged };
}

describe("parseCspReports", () => {
  it("reads report-uri's report, without its query, fragment or sample", () => {
    expect(parseCspReports(reportUriBody)).toEqual([
      {
        directive: "script-src-elem",
        blocked: "inline",
        document: "https://awbrn.example/matches/abc123",
        source: "https://awbrn.example/assets/index-abc.js",
        line: 12,
        column: 34,
        disposition: "report",
      },
    ]);
  });

  it("reads the Reporting API's csp-violation reports and nothing else", () => {
    expect(parseCspReports(reportingApiBody)).toEqual([
      {
        directive: "img-src",
        blocked: "https://tracker.example/pixel.gif",
        document: "https://awbrn.example/replay",
        line: 1,
        column: 2,
        disposition: "enforce",
      },
    ]);
  });

  it("falls back to the violated directive's name", () => {
    const [violation] = parseCspReports({
      "csp-report": { "violated-directive": "script-src 'self'", "blocked-uri": "eval" },
    });
    expect(violation).toMatchObject({ directive: "script-src", blocked: "eval" });
  });

  it("keeps only the scheme of a non-web address", () => {
    const [violation] = parseCspReports({
      "csp-report": {
        "effective-directive": "img-src",
        "blocked-uri": "data:image/png;base64,AAAA",
        "document-uri": "https://awbrn.example/",
        "source-file": "chrome-extension://abcdef/content.js",
      },
    });
    expect(violation).toMatchObject({ blocked: "data:", source: "chrome-extension:" });
  });

  it("refuses fields that are not what a browser would send", () => {
    const [violation] = parseCspReports({
      "csp-report": {
        "effective-directive": "<script>alert(1)</script>",
        "blocked-uri": "not a url at all",
        "document-uri": "javascript:alert(1)",
        "line-number": "12",
        "column-number": -1,
        disposition: "anything",
      },
    });
    expect(violation).toEqual({
      directive: "unknown",
      blocked: "unknown",
      document: "javascript:",
    });
  });

  it("caps a long address", () => {
    const [violation] = parseCspReports({
      "csp-report": { "document-uri": `https://awbrn.example/${"a".repeat(5000)}` },
    });
    expect(violation?.document.length).toBe(200);
  });

  it("yields nothing for anything else", () => {
    expect(parseCspReports(null)).toEqual([]);
    expect(parseCspReports("csp")).toEqual([]);
    expect(parseCspReports({ report: {} })).toEqual([]);
    expect(parseCspReports([1, "two", null])).toEqual([]);
  });
});

describe("handleCspReport", () => {
  it("logs a report and answers with no content", async () => {
    const { response, logged } = await send(reportRequest(JSON.stringify(reportUriBody)));

    expect(response.status).toBe(204);
    expect(logged).toHaveLength(1);
    expect(JSON.stringify(logged)).not.toMatch(/secret-slug|player@example\.com|session/);
  });

  it("logs a batch from the Reporting API", async () => {
    const { response, logged } = await send(
      reportRequest(JSON.stringify(reportingApiBody), {
        "Content-Type": "application/reports+json",
      }),
    );

    expect(response.status).toBe(204);
    expect(logged.map((violation) => violation.directive)).toEqual(["img-src"]);
  });

  it("logs at most a few reports from one request", async () => {
    const batch = Array.from({ length: 20 }, () => reportingApiBody[0]);
    const { response, logged } = await send(reportRequest(JSON.stringify(batch)));

    expect(response.status).toBe(204);
    expect(logged).toHaveLength(CSP_REPORT_MAX_LOGGED);
  });

  it("refuses a sender over its rate limit, logging nothing", async () => {
    const { response, logged } = await send(reportRequest(JSON.stringify(reportUriBody)), false);

    expect(response.status).toBe(429);
    expect(logged).toEqual([]);
  });

  it("refuses a body that says it is too large, without reading it", async () => {
    let asked = false;
    const response = await handleCspReport(
      reportRequest("{}", { "Content-Length": String(CSP_REPORT_MAX_BYTES + 1) }),
      {
        allow: async () => {
          asked = true;
          return true;
        },
        log: () => {},
      },
    );

    expect(response.status).toBe(413);
    expect(asked).toBe(false);
  });

  it("stops reading a body that grows too large", async () => {
    const encoder = new TextEncoder();
    const chunk = encoder.encode("x".repeat(4096));
    let pulled = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled += 1;
        if (pulled > 100) controller.close();
        else controller.enqueue(chunk);
      },
    });
    const request = new Request("https://awbrn.example/api/csp-report", {
      method: "POST",
      headers: { "Content-Type": "application/csp-report" },
      body,
      // @ts-expect-error: Node's fetch needs this for a stream body; workerd ignores it.
      duplex: "half",
    });

    const { response, logged } = await send(request);

    expect(response.status).toBe(413);
    expect(logged).toEqual([]);
    expect(pulled).toBeLessThan(100);
  });

  it("refuses any type a browser does not send reports as, before the rate limit", async () => {
    for (const type of ["text/plain", "application/json", "", "application/csp-report-x"]) {
      let asked = false;
      const response = await handleCspReport(
        reportRequest(JSON.stringify(reportUriBody), { "Content-Type": type }),
        {
          allow: async () => {
            asked = true;
            return true;
          },
          log: () => {
            throw new Error("logged");
          },
        },
      );

      expect(response.status, type).toBe(415);
      expect(asked, type).toBe(false);
    }
  });

  it("takes a report type with parameters, in any case", async () => {
    const { response, logged } = await send(
      reportRequest(JSON.stringify(reportUriBody), {
        "Content-Type": "Application/CSP-Report; charset=utf-8",
      }),
    );

    expect(response.status).toBe(204);
    expect(logged).toHaveLength(1);
  });

  it("refuses a body that is not JSON", async () => {
    const { response, logged } = await send(reportRequest("csp-report: yes"));

    expect(response.status).toBe(400);
    expect(logged).toEqual([]);
  });
});
