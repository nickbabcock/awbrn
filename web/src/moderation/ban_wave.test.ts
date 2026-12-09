import { describe, expect, it } from "vitest";
import { describeWave, hasLeftovers, NO_WAVE, runBanWave } from "./ban_wave.ts";

/** An act that does what `outcomes` says for each item, by name. */
function acts(outcomes: Record<string, "ok" | unknown>) {
  return async (name: string) => {
    const outcome = outcomes[name];
    if (outcome !== "ok") throw outcome;
  };
}

describe("runBanWave", () => {
  it("counts a lobby or map as already down only when the server says so", async () => {
    const tally = await runBanWave({
      close: acts({
        open: "ok",
        started: new Response("only an open lobby can be closed", { status: 409 }),
        crashed: new Response("Internal", { status: 500 }),
      }),
      hide: acts({
        up: "ok",
        hidden: new Response("Map is already hidden", { status: 409 }),
        offline: new TypeError("Failed to fetch"),
        refused: new Response("Forbidden", { status: 403 }),
      }),
      lobbies: ["open", "started", "crashed"],
      maps: ["up", "hidden", "offline", "refused"],
    });
    expect(tally).toEqual({
      closed: 1,
      alreadyClosed: 1,
      lobbiesLeft: 1,
      hidden: 1,
      alreadyHidden: 1,
      mapsLeft: 2,
    });
    expect(hasLeftovers(tally)).toBe(true);
    expect(describeWave(tally)).toEqual([
      "Closed 1 lobby and hid 1 map.",
      "1 lobby had already closed or started and 1 map was already hidden.",
      "1 lobby couldn't be closed and 2 maps couldn't be hidden.",
      "They're still listed below, to take down one by one.",
    ]);
  });

  it("never says a failed lobby had already closed", async () => {
    const tally = await runBanWave({
      close: acts({ one: new TypeError("Failed to fetch") }),
      hide: acts({}),
      lobbies: ["one"],
      maps: [],
    });
    expect(describeWave(tally)).toEqual([
      "1 lobby couldn't be closed.",
      "It's still listed below, to take down one by one.",
    ]);
    expect(hasLeftovers(tally)).toBe(true);
  });

  it("counts a map left up as a leftover too", async () => {
    const tally = await runBanWave({
      close: acts({}),
      hide: acts({ one: new Response("Internal", { status: 500 }) }),
      lobbies: [],
      maps: ["one"],
    });
    expect(hasLeftovers(tally)).toBe(true);
    expect(describeWave(tally)).toEqual([
      "1 map couldn't be hidden.",
      "It's still listed below, to take down one by one.",
    ]);
  });

  it("says nothing of a wave that didn't run, or that took everything down", async () => {
    expect(describeWave(NO_WAVE)).toEqual([]);
    expect(hasLeftovers(NO_WAVE)).toBe(false);
    const tally = await runBanWave({
      close: acts({ a: "ok", b: "ok" }),
      hide: acts({}),
      lobbies: ["a", "b"],
      maps: [],
    });
    expect(describeWave(tally)).toEqual(["Closed 2 lobbies."]);
    expect(hasLeftovers(tally)).toBe(false);
  });
});
