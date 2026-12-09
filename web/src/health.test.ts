import { env, exports } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BUILD_ID } from "#/build_id.ts";
import { healthResponse, isHealthRequest } from "./health.ts";

/** A database that fails every query, and counts how often it was asked. */
function failingDatabase(message: string): { db: D1Database; asked: () => number } {
  let asked = 0;
  const db = {
    prepare: () => ({
      first: async () => {
        asked += 1;
        throw new Error(message);
      },
    }),
  } as unknown as D1Database;
  return { db, asked: () => asked };
}

/** A database the plain check must never touch. */
const untouchableDatabase = {
  prepare: () => {
    throw new Error("the plain health check asked the database");
  },
} as unknown as D1Database;

describe("the health check", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("is answered by the worker before the router, with the build and no caching", async () => {
    const response = await exports.default.fetch(new Request("https://awbrn.test/api/health"));

    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(response.headers.get("Content-Type")).toContain("application/json");
    expect(await response.json()).toEqual({ status: "ok", build: BUILD_ID });
  });

  it("asks nothing of the database unless asked to go deep", async () => {
    const response = await healthResponse(
      new Request("https://awbrn.test/api/health"),
      untouchableDatabase,
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ status: "ok", build: BUILD_ID });
  });

  it("reports the database when asked to go deep", async () => {
    const response = await exports.default.fetch(
      new Request("https://awbrn.test/api/health?deep=1"),
    );

    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(await response.json()).toEqual({ status: "ok", build: BUILD_ID, db: "ok" });
  });

  it("answers 503 for a database that fails, says nothing of why, and logs why", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const { db } = failingDatabase("D1_ERROR: no such table: secret_internal_table");

    const response = await healthResponse(new Request("https://awbrn.test/api/health?deep=1"), db);

    expect(response.status).toBe(503);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    const text = await response.text();
    expect(JSON.parse(text)).toEqual({ status: "degraded", build: BUILD_ID, db: "unavailable" });
    expect(text).not.toContain("secret_internal_table");

    expect(logged).toHaveBeenCalledExactlyOnceWith({
      event: "health.db_check_failed",
      error: "D1_ERROR: no such table: secret_internal_table",
      errorName: "Error",
      stack: expect.any(String),
    });
  });

  it("asks the database once per window however often it is asked", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { db, asked } = failingDatabase("down");
    const deep = () => new Request("https://awbrn.test/api/health?deep=1");

    await Promise.all([
      healthResponse(deep(), db, { now: 1_000 }),
      healthResponse(deep(), db, { now: 1_000 }),
      healthResponse(deep(), db, { now: 5_000 }),
    ]);
    expect(asked()).toBe(1);

    // The window has passed: the next check asks again.
    const later = await healthResponse(deep(), db, { now: 11_000 });
    expect(later.status).toBe(503);
    expect(asked()).toBe(2);
  });

  it("answers 503 for a database that never answers, without waiting on it", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const hung = {
      prepare: () => ({ first: () => new Promise(() => {}) }),
    } as unknown as D1Database;

    const response = await healthResponse(
      new Request("https://awbrn.test/api/health?deep=1"),
      hung,
      { probeTimeoutMs: 20 },
    );

    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({
      status: "degraded",
      build: BUILD_ID,
      db: "unavailable",
    });
    expect(logged).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        event: "health.db_check_failed",
        error: "the database did not answer within 20 ms",
      }),
    );
  });

  it("answers a HEAD with the status and no body", async () => {
    const response = await healthResponse(
      new Request("https://awbrn.test/api/health", { method: "HEAD" }),
      env.DB,
    );

    expect(response.status).toBe(200);
    expect(response.body).toBeNull();
  });

  it("takes only a GET or HEAD of its own path", () => {
    expect(isHealthRequest(new Request("https://awbrn.test/api/health"))).toBe(true);
    expect(isHealthRequest(new Request("https://awbrn.test/api/health?deep=1"))).toBe(true);
    expect(isHealthRequest(new Request("https://awbrn.test/api/health", { method: "POST" }))).toBe(
      false,
    );
    expect(isHealthRequest(new Request("https://awbrn.test/api/healthz"))).toBe(false);
    expect(isHealthRequest(new Request("https://awbrn.test/api/health/"))).toBe(false);
  });
});
