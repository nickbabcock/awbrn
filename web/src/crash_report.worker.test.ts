import { afterEach, describe, expect, it, vi } from "vitest";
import { recordCrash } from "./crash_report.server.ts";
import { CRASH_MESSAGE_MAX, CRASH_REPORT_PATH, type CrashReport } from "./crash_report.ts";

const report: CrashReport = {
  event: "browser.engine_crashed",
  message: "panicked at board.rs:12:5:\nno such tile",
  stack: "RuntimeError: unreachable\n    at wasm-function[12]",
  page: "matches",
  // As long as a build of uncommitted changes is named.
  build: `${"c".repeat(40)}-dirty-${crypto.randomUUID()}`,
};

function send(body: unknown, address: string, type = "application/json"): Promise<Response> {
  return recordCrash(
    new Request(`https://awbrn.test${CRASH_REPORT_PATH}`, {
      method: "POST",
      headers: { "Content-Type": type, "CF-Connecting-IP": address, "User-Agent": "Firefox" },
      body: JSON.stringify(body),
    }),
  );
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("a browser's crash report", () => {
  it("is logged as a failure, with the browser it came from", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});

    expect((await send(report, "192.0.2.1")).status).toBe(204);

    expect(logged).toHaveBeenCalledExactlyOnceWith({
      event: "browser.engine_crashed",
      page: "matches",
      build: report.build,
      browser: "Firefox",
      error: report.message,
      errorName: "Error",
      stack: report.stack,
      cause: undefined,
    });
  });

  it("is refused unlogged when it is malformed, oversized, or from another site's form", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});

    const answers = await Promise.all([
      send({ ...report, event: "match.alarm_failed" }, "192.0.2.2"),
      send({ ...report, message: "x".repeat(CRASH_MESSAGE_MAX + 1) }, "192.0.2.2"),
      send(report, "192.0.2.2", "text/plain"),
    ]);

    expect(answers.map((answer) => answer.status)).toEqual([400, 400, 415]);
    expect(logged).not.toHaveBeenCalled();
  });

  it("is limited for each network", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const statuses: number[] = [];
    for (let sent = 0; sent < 11; sent += 1)
      statuses.push((await send(report, "192.0.2.3")).status);

    expect(statuses).toEqual([...Array<number>(10).fill(204), 429]);
    expect((await send(report, "192.0.2.4")).status).toBe(204);
  });
});
