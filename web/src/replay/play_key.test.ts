import { describe, expect, it, vi } from "vitest";
import { pressPlayKey } from "./play_key.ts";

describe("pressPlayKey", () => {
  // Whatever the board holds: a step can stop a play before the key, still
  // showing Pause, hears of it, and that press must pause, not play again.
  it("asks for the opposite of what the key shows, never a toggle", async () => {
    const replaySetPlaying = vi.fn(async (_playing: boolean) => {});
    await pressPlayKey({ replaySetPlaying }, true);
    await pressPlayKey({ replaySetPlaying }, false);
    expect(replaySetPlaying.mock.calls).toEqual([[false], [true]]);
  });
});
