import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { CRASH_MESSAGE_MAX, CRASH_STACK_MAX, type CrashReport } from "./crash_report.ts";

const send = vi.fn<typeof fetch>(async () => new Response(null, { status: 204 }));
let reportCrash: typeof import("./crash_report.ts").reportCrash;

const sent = () =>
  send.mock.calls.map(([, init]) => JSON.parse(init?.body as string) as CrashReport);

beforeEach(async () => {
  vi.stubGlobal("fetch", send);
  vi.stubGlobal("location", { pathname: "/matches/secret-id" });
  // What a page has reported lasts as long as the page.
  vi.resetModules();
  ({ reportCrash } = await import("./crash_report.ts"));
});

afterEach(() => {
  vi.unstubAllGlobals();
  send.mockClear();
});

it("cuts a report to what the server takes, and leaves out which match it was", () => {
  reportCrash("browser.page_failed", { message: "m".repeat(9_999), stack: "s".repeat(9_999) });

  expect(sent()).toEqual([
    {
      event: "browser.page_failed",
      message: "m".repeat(CRASH_MESSAGE_MAX),
      stack: "s".repeat(CRASH_STACK_MAX),
      page: "matches",
      build: "dev",
    },
  ]);
});

it("sends each failure once, and no more than five", () => {
  for (const message of ["a", "a", "b", "c", "d", "e", "f"]) {
    reportCrash("browser.page_failed", { message });
  }

  expect(sent().map(({ message }) => message)).toEqual(["a", "b", "c", "d", "e"]);
});

it.each([
  "TypeError: Failed to fetch dynamically imported module: https://awbrn.test/assets/maps-1.js",
  "TypeError: error loading dynamically imported module: https://awbrn.test/assets/maps-1.js",
  "TypeError: Importing a module script failed.",
  "TypeError: NetworkError when attempting to fetch resource.",
  "TypeError: Load failed",
  "",
])("sends nothing about a file that did not arrive: %s", (message) => {
  reportCrash("browser.page_failed", { message });
  expect(send).not.toHaveBeenCalled();
});
