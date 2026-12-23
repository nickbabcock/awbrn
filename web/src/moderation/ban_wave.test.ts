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
  it("counts a map as already hidden only when the server says so", async () => {
    const tally = await runBanWave({
      hide: acts({
        up: "ok",
        hidden: new Response("Map is already hidden", { status: 409 }),
        offline: new TypeError("Failed to fetch"),
        refused: new Response("Forbidden", { status: 403 }),
      }),
      maps: ["up", "hidden", "offline", "refused"],
    });
    expect(tally).toEqual({ hidden: 1, alreadyHidden: 1, mapsLeft: 2 });
    expect(hasLeftovers(tally)).toBe(true);
    expect(describeWave(tally)).toEqual([
      "Hid 1 map.",
      "1 map was already hidden.",
      "2 maps couldn't be hidden.",
      "They're still listed below, to hide one by one.",
    ]);
  });

  it("counts a map left up as a leftover", async () => {
    const tally = await runBanWave({
      hide: acts({ one: new Response("Internal", { status: 500 }) }),
      maps: ["one"],
    });
    expect(hasLeftovers(tally)).toBe(true);
    expect(describeWave(tally)).toEqual([
      "1 map couldn't be hidden.",
      "It's still listed below, to hide one by one.",
    ]);
  });

  it("says nothing of a wave that didn't run, or that hid everything", async () => {
    expect(describeWave(NO_WAVE)).toEqual([]);
    expect(hasLeftovers(NO_WAVE)).toBe(false);
    const tally = await runBanWave({ hide: acts({ a: "ok", b: "ok" }), maps: ["a", "b"] });
    expect(describeWave(tally)).toEqual(["Hid 2 maps."]);
    expect(hasLeftovers(tally)).toBe(false);
  });
});
