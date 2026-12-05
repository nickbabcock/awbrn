import { describe, expect, it } from "vitest";
import { pressPlayKey } from "./play_key.ts";

/** A board that plays until a step stops it, and the play key the page shows for it. */
function board() {
  let playing = false;
  const runner = {
    replaySetPlaying: async (value: boolean) => {
      playing = value;
    },
  };
  return {
    runner,
    get playing() {
      return playing;
    },
    play: () => (playing = true),
    /** The viewer steps: the board stops the play before the page hears. */
    step: () => (playing = false),
  };
}

describe("pressPlayKey", () => {
  it("leaves a board a step just stopped paused when the key still shows Pause", async () => {
    const game = board();
    game.play();
    const shownPlaying = true;
    game.step();
    await pressPlayKey(game.runner, shownPlaying);
    expect(game.playing).toBe(false);
  });

  it("pauses a playing board from Pause", async () => {
    const game = board();
    game.play();
    await pressPlayKey(game.runner, true);
    expect(game.playing).toBe(false);
  });

  it("plays from Play", async () => {
    const game = board();
    await pressPlayKey(game.runner, false);
    expect(game.playing).toBe(true);
  });
});
