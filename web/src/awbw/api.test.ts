import { afterEach, describe, expect, it, vi } from "vitest";
import { FAILED_LOOKUP_COOLDOWN_MS, resolveAwbwUsername } from "./api.ts";

/** A user id no other test has looked up, as the lookups are kept for the module's life. */
let nextUserId = 1_000;
function freshUserId(): number {
  return nextUserId++;
}

function answer(userId: number, username: string | null): Response {
  return Response.json({ userId, username });
}

describe("resolveAwbwUsername", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("keeps an answer for the life of the page", async () => {
    const userId = freshUserId();
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(answer(userId, "Andy"));

    expect(await resolveAwbwUsername(userId)).toBe("Andy");
    expect(await resolveAwbwUsername(userId)).toBe("Andy");
    expect(fetchSpy).toHaveBeenCalledOnce();
  });

  it("tries a busy lookup once more after the wait it asks for", async () => {
    const userId = freshUserId();
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response("busy", { status: 503, headers: { "Retry-After": "0" } }))
      .mockResolvedValueOnce(answer(userId, "Sami"));

    expect(await resolveAwbwUsername(userId)).toBe("Sami");
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  it("asks again for a name it could not get while busy, after the cooldown", async () => {
    const userId = freshUserId();
    const busy = () => new Response("busy", { status: 429, headers: { "Retry-After": "0" } });
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(busy())
      .mockResolvedValueOnce(busy())
      .mockResolvedValueOnce(answer(userId, "Max"));

    expect(await resolveAwbwUsername(userId)).toBeNull();
    expect(await resolveAwbwUsername(userId)).toBeNull();
    expect(fetchSpy).toHaveBeenCalledTimes(2);

    const now = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(now + FAILED_LOOKUP_COOLDOWN_MS + 1);
    expect(await resolveAwbwUsername(userId)).toBe("Max");
    expect(fetchSpy).toHaveBeenCalledTimes(3);
  });

  it("asks AWBW once a minute at most while lookups fail, however often the page asks", async () => {
    const userId = freshUserId();
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(async () => new Response("Bad Gateway", { status: 502 }));
    const start = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(start);

    // Replay playback looks the seat up again on every step.
    for (let step = 0; step < 50; step++) {
      expect(await resolveAwbwUsername(userId)).toBeNull();
    }
    expect(fetchSpy).toHaveBeenCalledOnce();

    clock.mockReturnValue(start + FAILED_LOOKUP_COOLDOWN_MS + 1);
    for (let step = 0; step < 50; step++) {
      await resolveAwbwUsername(userId);
    }
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });
});
