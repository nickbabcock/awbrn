import { env } from "cloudflare:workers";
import { drizzle } from "drizzle-orm/d1";
import { eq } from "drizzle-orm";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { getAuth } from "#/auth/auth.server.ts";
import { awbwMapDataSchema } from "#/awbw/schemas.ts";
import { mapRevisions, maps, matches } from "#/db/global.ts";
import { canonicalizeAwbwMap } from "#/server_wasm.ts";
import awbwMap from "../../../assets/maps/61748.json";
import { defaultMatchClock, MATCH_NAME_MAX, MAX_STARTING_FUNDS } from "./schemas.ts";

/**
 * `createMatchFn` run the way the Start handler runs it: inside the request's
 * event and Start context, through the extracted export the handler calls,
 * so the request passes through the middleware chain (session, actor, rate
 * limit), then the validator, then the handler, in the order they run in
 * production. The session is a real one, from a cookie better-auth set.
 *
 * Only the HTTP transport is skipped. The handler finds a server function by
 * an id the dev server resolves, which the test runner cannot do, so the two
 * stores the handler would open are opened here. They live on `globalThis`
 * under the keys TanStack Start registers them with.
 *
 * Written against TanStack Start 1.169 (start-server-core 1.169.45). It relies
 * on three of its internals, any of which an upgrade may rename:
 * - the compiler's split module, `?tss-serverfn-split`;
 * - the export it generates there, `<name>_createServerFn_handler`;
 * - the `tanstack-start:event-storage` and
 *   `tanstack-start:start-storage-context` global stores.
 * A rename shows up as an import error or "has not registered" from `store`,
 * not as a failed assertion; fix the test against the new names then.
 */
interface ContextStore {
  run<T>(store: unknown, callback: () => T): T;
}

function store(key: string): ContextStore {
  const found = (globalThis as Record<symbol, unknown>)[Symbol.for(key)];
  if (!found) throw new Error(`TanStack Start has not registered ${key}`);
  return found as ContextStore;
}

type ServerFnResult = { result: unknown } | { error: unknown };

async function callCreateMatch(data: unknown): Promise<ServerFnResult> {
  // The Start compiler makes this module out of `matches.functions.ts`; it is
  // the export the handler calls. TypeScript has no file to read it from.
  // @ts-expect-error a module only the compiler can resolve
  const split = (await import("./matches.functions.ts?tss-serverfn-split")) as {
    createMatchFn_createServerFn_handler: (opts: unknown) => Promise<ServerFnResult>;
  };
  const request = new Request("http://localhost/_serverFn/createMatchFn", {
    method: "POST",
    headers: { Cookie: cookie },
  });
  return store("tanstack-start:event-storage").run({ request }, () =>
    store("tanstack-start:start-storage-context").run(
      {
        request,
        startOptions: {},
        contextAfterGlobalMiddlewares: {},
        executedRequestMiddlewares: new Set(),
        handlerType: "serverFn",
      },
      () => split.createMatchFn_createServerFn_handler({ data, method: "POST", context: {} }),
    ),
  );
}

function errorOf(outcome: ServerFnResult): string {
  if (!("error" in outcome)) throw new Error("the call succeeded");
  return outcome.error instanceof Error ? outcome.error.message : String(outcome.error);
}

const db = drizzle(env.DB);
const MAP_ID = "cmfntestmap1";
let cookie = "";
let userId = "";

function request(overrides: { name?: string; startingFunds?: number } = {}) {
  return {
    name: overrides.name ?? "Riverside Duel",
    map: { mapId: MAP_ID, revision: 1 },
    isPrivate: false,
    settings: {
      fogEnabled: false,
      startingFunds: overrides.startingFunds ?? 1000,
      hotseatEnabled: false,
      bannedCoIds: [],
      clock: defaultMatchClock,
    },
  };
}

async function matchNamed(name: string) {
  return db.select({ id: matches.id }).from(matches).where(eq(matches.name, name)).get();
}

beforeAll(async () => {
  const signUp = await getAuth().api.signUpEmail({
    body: { email: "create-match-fn@example.com", password: "correct-horse-battery", name: "Host" },
    asResponse: true,
  });
  cookie = signUp.headers
    .getSetCookie()
    .map((header) => header.split(";")[0])
    .join("; ");
  userId = ((await signUp.json()) as { user: { id: string } }).user.id;

  const imported = canonicalizeAwbwMap(awbwMapDataSchema.parse(awbwMap));
  const now = new Date();
  await env.CONTENT.put(
    `maps/doc/v1/${imported.contentHash}`,
    JSON.stringify({
      width: imported.document.width,
      height: imported.document.height,
      terrain: imported.document.terrain,
      units: imported.document.units,
    }),
  );
  await db.insert(maps).values({
    id: MAP_ID,
    name: imported.document.metadata.name,
    author: imported.document.metadata.author,
    currentRevision: 1,
    createdAt: now,
    updatedAt: now,
  });
  await db.insert(mapRevisions).values({
    mapId: MAP_ID,
    revision: 1,
    contentHash: imported.contentHash,
    width: imported.document.width,
    height: imported.document.height,
    playerCount: imported.document.metadata.player_count,
    propertySignature: imported.propertySignature,
    unitSignature: imported.unitSignature,
    createdAt: now,
    lastSeenAt: now,
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("createMatchFn", () => {
  it("opens a lobby under the name in its stored form", async () => {
    const outcome = await callCreateMatch(request({ name: "  Cafe\u0301   Duel \u{1F389} " }));

    expect("result" in outcome).toBe(true);
    expect(await matchNamed("Caf\u00e9 Duel \u{1F389}")).toBeDefined();
  });

  it("refuses a name longer than the limit", async () => {
    const name = "x".repeat(MATCH_NAME_MAX + 1);

    expect(errorOf(await callCreateMatch(request({ name })))).toContain(
      `${MATCH_NAME_MAX} characters at most`,
    );
    expect(await matchNamed(name)).toBeUndefined();
  });

  it("refuses a name with a bidi override", async () => {
    const name = "Duel \u202Etxt.exe";

    expect(errorOf(await callCreateMatch(request({ name })))).toContain(
      "hidden or control characters",
    );
    expect(await matchNamed(name)).toBeUndefined();
  });

  it("refuses starting funds above the ceiling", async () => {
    const outcome = await callCreateMatch(
      request({ name: "Rich Duel", startingFunds: MAX_STARTING_FUNDS + 1000 }),
    );

    expect(errorOf(outcome)).toContain("starting funds are at most");
    expect(await matchNamed("Rich Duel")).toBeUndefined();
  });

  it("spends a rate-limit token before the request is validated", async () => {
    const limit = vi.spyOn(env.CREATE_MATCH_RATE_LIMITER, "limit");

    errorOf(await callCreateMatch(request({ name: "" })));

    expect(limit).toHaveBeenCalledWith({ key: `user:${userId}` });
  });

  it("turns away a caller over the limit even when the request is malformed", async () => {
    vi.spyOn(env.CREATE_MATCH_RATE_LIMITER, "limit").mockResolvedValue({ success: false });

    expect(errorOf(await callCreateMatch({ name: 42 }))).toContain("too many requests");
  });
});
