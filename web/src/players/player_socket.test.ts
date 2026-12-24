import { env, exports } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import { getAuth } from "#/auth/auth.server.ts";
import { forwardPlayerSocket } from "./player_socket.ts";

/** A user, signed in, as the cookie a browser would send. */
async function signedIn(): Promise<string> {
  const id = crypto.randomUUID();
  const response = await getAuth().api.signUpEmail({
    body: {
      email: `player-socket-${id}@example.com`,
      name: `Socket ${id.slice(0, 8)}`,
      password: "correct-horse-battery",
    },
    asResponse: true,
  });
  return response.headers
    .getSetCookie()
    .map((value) => value.split(";")[0])
    .join("; ");
}

function upgrade(query: string, cookie: string | null = null): Request {
  const headers = new Headers({ Upgrade: "websocket" });
  if (cookie !== null) headers.set("Cookie", cookie);
  return new Request(`https://awbrn.test/api/player/ws${query}`, { headers });
}

describe("a player socket upgrade in the worker", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("refuses a page that names no build before it asks who is signed in or wakes their object", async () => {
    const wake = vi.spyOn(exports.PlayerDurableObject, "getByName");
    const limit = vi.spyOn(env.WS_UPGRADE_RATE_LIMITER, "limit");
    // From before builds were named: refused outright, so it never opens a
    // socket to retry at once after. Past the check, it would be a 401.
    expect((await forwardPlayerSocket(upgrade(""), "build-2")).status).toBe(426);
    expect((await forwardPlayerSocket(upgrade("", await signedIn()), "build-2")).status).toBe(426);
    expect(wake).not.toHaveBeenCalled();
    expect(limit).not.toHaveBeenCalled();
  });

  it("leaves a page that names another build to the object, which runs one build", async () => {
    // A worker of the last build may serve a page of the next during a
    // rollout: it is not the one to tell that page to reload.
    expect((await forwardPlayerSocket(upgrade("?build=build-1"), "build-2")).status).toBe(401);
    const wake = vi.spyOn(exports.PlayerDurableObject, "getByName");
    const cookie = await signedIn();
    const response = await forwardPlayerSocket(upgrade("?build=build-1", cookie), "build-2");
    expect(response.status).toBe(101);
    expect(wake).toHaveBeenCalledOnce();
    response.webSocket?.accept();
    response.webSocket?.close(1000, "the test is over");
  });

  it("lets any page through to a dev host", async () => {
    expect((await forwardPlayerSocket(upgrade(""), "dev")).status).toBe(401);
  });
});
