import { env } from "cloudflare:workers";
import { notFound, redirect } from "@tanstack/react-router";
import { APIError } from "better-auth/api";
import { afterEach, describe, expect, it, vi } from "vitest";
import { getAuth } from "#/auth/auth.server.ts";
import { listCatalogMaps } from "#/maps/maps.server.ts";
import { requireFnRateLimit } from "#/rate_limit.ts";
import { pageSafeError, serverErrorMiddleware } from "#/server_error_middleware.ts";
import { startInstance } from "#/start.ts";
import { resultError, SERVER_FAILURE_MESSAGE, UserFacingError } from "#/user_facing_error.ts";

const REQUEST = new Request("https://awbrn.test/maps?rank=S", {
  headers: { "cf-ray": "8f00000000000000-SJC" },
});

// The middleware reads the request it runs in, which a test has none of.
vi.mock("@tanstack/react-start/server", async (original) => ({
  ...(await original<typeof import("@tanstack/react-start/server")>()),
  getRequest: () => REQUEST,
}));

/** Words a failed query puts in its message, any of which would show the schema. */
const QUERY_DETAIL = /Failed query|no such table|map_revisions|select|SQLITE/i;

/** The error a catalog read throws when its table is gone, as after a bad migration. */
async function failedQuery(): Promise<unknown> {
  await env.DB.exec("ALTER TABLE maps RENAME TO maps_moved");
  try {
    await listCatalogMaps({});
  } catch (error) {
    return error;
  } finally {
    await env.DB.exec("ALTER TABLE maps_moved RENAME TO maps");
  }
  throw new Error("the catalog read did not fail");
}

/** What a page or a server function's response would carry: the error's message. */
function shown(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

describe("pageSafeError", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("keeps a failed query's words off the page and logs them with the request", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const error = await failedQuery();
    expect(shown(error)).toMatch(QUERY_DETAIL);

    const safe = pageSafeError(error, REQUEST, "listMapsFn");

    expect(shown(safe)).toBe(SERVER_FAILURE_MESSAGE);
    expect(shown(safe)).not.toMatch(QUERY_DETAIL);
    expect(safe).not.toHaveProperty("cause");
    expect(logged).toHaveBeenCalledWith("Server function listMapsFn failed:", error, {
      method: "GET",
      path: "/maps",
      ray: "8f00000000000000-SJC",
    });
  });

  it("replaces a plain Error, which is what a library or a slip throws", () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    expect(shown(pageSafeError(new Error("D1_ERROR: secret"), REQUEST, "fn"))).toBe(
      SERVER_FAILURE_MESSAGE,
    );
    expect(shown(pageSafeError("a thrown string", REQUEST, "fn"))).toBe(SERVER_FAILURE_MESSAGE);
  });

  it("lets a refusal through as it was written, without logging it", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const limiter = { limit: async () => ({ success: false }) } as unknown as RateLimit;
    const refusal = await requireFnRateLimit(limiter, "user:a").catch((error: unknown) => error);

    expect(pageSafeError(refusal, REQUEST, "fn")).toBe(refusal);
    expect(shown(refusal)).toBe("too many requests; try again in a minute");
    const written = new UserFacingError("This map changed after you opened it.");
    expect(pageSafeError(written, REQUEST, "fn")).toBe(written);
    expect(logged).not.toHaveBeenCalled();
  });

  it("lets a refused result through and keeps a failed one", () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const refused = resultError({ message: "match not found", httpStatus: 404 });
    const failed = resultError({ message: "D1_ERROR: no such table: matches", httpStatus: 502 });

    expect(shown(pageSafeError(refused, REQUEST, "fn"))).toBe("match not found");
    expect(shown(pageSafeError(failed, REQUEST, "fn"))).toBe(SERVER_FAILURE_MESSAGE);
  });

  it("lets the auth library's refusals through and keeps its failures", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const refused = new APIError("FORBIDDEN", { message: "You cannot change your own role" });
    const failed = new APIError("INTERNAL_SERVER_ERROR", { message: "D1_ERROR: no such table" });
    // A body its endpoint library refuses before better-auth sees it, which
    // throws that library's own error class rather than better-auth's.
    const malformed = await getAuth()
      .api.signInEmail({ body: { email: 7 } as never })
      .catch((error: unknown) => error);

    expect(pageSafeError(refused, REQUEST, "fn")).toBe(refused);
    expect(malformed).not.toBeInstanceOf(APIError);
    expect(pageSafeError(malformed, REQUEST, "fn")).toBe(malformed);
    expect(shown(pageSafeError(failed, REQUEST, "fn"))).toBe(SERVER_FAILURE_MESSAGE);
  });

  it("lets a redirect, a status and a not-found through for the router", () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const moved = redirect({ to: "/auth" });
    const forbidden = new Response("Forbidden", { status: 403 });
    const missing = notFound();

    expect(pageSafeError(moved, REQUEST, "fn")).toBe(moved);
    expect(pageSafeError(forbidden, REQUEST, "fn")).toBe(forbidden);
    expect(pageSafeError(missing, REQUEST, "fn")).toBe(missing);
    expect(logged).not.toHaveBeenCalled();
  });
});

describe("serverErrorMiddleware", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("wraps every server function", async () => {
    const options = await startInstance.getOptions();
    expect(options.functionMiddleware).toContain(serverErrorMiddleware);
  });

  it("puts what fails inside it through pageSafeError", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const error = await failedQuery();
    const refusal = new UserFacingError("select an allowed commander");
    const run = (thrown: unknown) =>
      serverErrorMiddleware.options.server!({
        next: () => Promise.reject(thrown),
        serverFnMeta: { id: "id", name: "listMapsFn", filename: "src/maps/maps.functions.ts" },
      } as never);

    await expect(run(error)).rejects.toThrow(new Error(SERVER_FAILURE_MESSAGE));
    await expect(run(refusal)).rejects.toBe(refusal);
    expect(logged).toHaveBeenCalledOnce();
    expect(logged.mock.calls[0]?.[2]).toMatchObject({ path: "/maps" });
  });
});

describe("server code", () => {
  // Read as text: what is checked is how the code is written.
  const sources = import.meta.glob<string>(["./**/*.functions.ts", "./**/*.server.ts"], {
    query: "?raw",
    import: "default",
    eager: true,
  });

  it("builds no plain Error without saying it is not a refusal", () => {
    // A plain Error reaches the page as SERVER_FAILURE_MESSAGE, so one that
    // was meant for the player is lost without a sound. Each must be a
    // choice: a UserFacingError or resultError for the player, or a
    // "Not a refusal:" comment on the line above for the server's own.
    expect(Object.keys(sources)).toContain("./maps/maps.server.ts");
    expect(Object.keys(sources)).toContain("./matches/matches.functions.ts");

    const unmarked = Object.entries(sources).flatMap(([file, text]) => {
      const lines = text.split("\n");
      return lines.flatMap((line, index) =>
        /\bnew Error\(/.test(line) && !/\/\/ Not a refusal:/.test(lines[index - 1] ?? "")
          ? [`${file}:${index + 1}: ${line.trim()}`]
          : [],
      );
    });
    expect(unmarked).toEqual([]);
  });
});
