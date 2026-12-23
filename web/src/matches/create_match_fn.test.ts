import { env } from "cloudflare:workers";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { getAuth } from "#/auth/auth.server.ts";
import { callServerFn, type ServerFnHandler, type ServerFnOutcome } from "../../test/server_fn.ts";
import { defaultMatchClock } from "./schemas.ts";

let createMatchHandler: ServerFnHandler;

// The first import compiles all the module reaches, which can outlast a test's
// own timeout on a busy machine.
beforeAll(async () => {
  // @ts-expect-error a module only the compiler can resolve
  const split = (await import("./matches.functions.ts?tss-serverfn-split")) as {
    createMatchFn_createServerFn_handler: typeof createMatchHandler;
  };
  createMatchHandler = split.createMatchFn_createServerFn_handler;
}, 60_000);

const callCreateMatch = (data: unknown) => callServerFn(createMatchHandler, cookie, data);

function errorOf(outcome: ServerFnOutcome): string {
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
