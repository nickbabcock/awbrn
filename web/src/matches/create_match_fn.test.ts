import { env } from "cloudflare:workers";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { getAuth } from "#/auth/auth.server.ts";
import { defaultMatchClock } from "./schemas.ts";

/**
 * Runs `createMatchFn` through its real middleware, validator and handler, in
 * production's order, with a session cookie better-auth set.
 *
 * The test runner cannot resolve a server function's HTTP route, so this leans
 * on TanStack Start internals (1.169) that an upgrade may rename: the
 * `?tss-serverfn-split` module, its `<name>_createServerFn_handler` export, and
 * the two `tanstack-start:*` stores on `globalThis`. A rename shows up as an
 * import error or "has not registered", not a failed assertion.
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

let createMatchHandler: (opts: unknown) => Promise<ServerFnResult>;

// The first import compiles all the module reaches, which can outlast a test's
// own timeout on a busy machine.
beforeAll(async () => {
  // @ts-expect-error a module only the compiler can resolve
  const split = (await import("./matches.functions.ts?tss-serverfn-split")) as {
    createMatchFn_createServerFn_handler: typeof createMatchHandler;
  };
  createMatchHandler = split.createMatchFn_createServerFn_handler;
}, 60_000);

async function callCreateMatch(data: unknown): Promise<ServerFnResult> {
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
      () => createMatchHandler({ data, method: "POST", context: {} }),
    ),
  );
}

function errorOf(outcome: ServerFnResult): string {
  if (!("error" in outcome)) throw new Error("the call succeeded");
  return outcome.error instanceof Error ? outcome.error.message : String(outcome.error);
}

let cookie = "";
let userId = "";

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
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("createMatchFn", () => {
  it("refuses a name that hides characters", async () => {
    const outcome = await callCreateMatch({
      name: "Duel \u202Etxt.exe",
      map: { mapId: "cmfntestmap1", revision: 1 },
      isPrivate: false,
      settings: { fogEnabled: false, startingFunds: 1000, clock: defaultMatchClock },
    });

    expect(errorOf(outcome)).toContain("hidden or control characters");
  });

  it("counts a malformed request against the caller's limit", async () => {
    const limit = vi
      .spyOn(env.CREATE_MATCH_RATE_LIMITER, "limit")
      .mockResolvedValue({ success: false });

    expect(errorOf(await callCreateMatch({ name: 42 }))).toContain("too many requests");
    expect(limit).toHaveBeenCalledExactlyOnceWith({ key: `user:${userId}` });
  });
});
