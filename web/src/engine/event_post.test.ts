import { describe, expect, it } from "vitest";
import type { GameEvent } from "#/wasm/awbrn_wasm.js";
import { EventPost } from "./event_post.ts";

const day = (day: number) => ({ type: "NewDay", day }) as GameEvent;
const view = { type: "BoardView" } as GameEvent;
const opened = (generation: number) =>
  ({ type: "BoardOpened", generation, keepView: false }) as GameEvent;
const failed = (generation: number) =>
  ({ type: "BoardFailed", generation, reason: "no map" }) as GameEvent;

/** A page that runs each batch when told to, as one across the worker does. */
function page() {
  const batches: GameEvent[][] = [];
  const generations: number[] = [];
  const runs: (() => void)[] = [];
  const post = new EventPost(
    (generation, events) =>
      new Promise<void>((resolve) =>
        runs.push(() => {
          generations.push(generation);
          batches.push(events);
          resolve();
        }),
      ),
  );
  const runAll = () => {
    for (const run of runs.splice(0)) run();
  };
  return { batches, generations, post, runAll, runs };
}

describe("EventPost", () => {
  it("sends one update's events together, and the view at once, after what came before it", async () => {
    const { batches, post, runAll, runs } = page();
    post.post(day(2));
    post.post(view);
    expect(runs).toHaveLength(1);
    post.post(day(3));
    await Promise.resolve();
    runAll();
    expect(batches).toEqual([[day(2), view], [day(3)]]);
  });

  it("sends each board's events apart, with the board they are of", async () => {
    const { batches, generations, post, runAll } = page();
    post.post(day(2));
    post.post(opened(4));
    post.post(day(1));
    post.post(view);
    post.post(day(5));
    await Promise.resolve();
    runAll();
    expect(batches).toEqual([[day(2)], [opened(4), day(1), view], [day(5)]]);
    expect(generations).toEqual([0, 4, 4]);
  });

  it("sends a board that failed apart from the last, with the board it was to be", async () => {
    const { batches, generations, post, runAll } = page();
    post.post(day(2));
    post.post(failed(6));
    post.post(day(1));
    await Promise.resolve();
    runAll();
    expect(batches).toEqual([[day(2)], [failed(6), day(1)]]);
    expect(generations).toEqual([0, 6]);
  });

  it("settles a command once the page has run what its update said", async () => {
    const { batches, post, runAll, runs } = page();
    post.post(day(2));
    let settled = false;
    const heard = post.heard().then(() => (settled = true));
    // Sent at once, not on the batch's own turn.
    expect(runs).toHaveLength(1);
    await Promise.resolve();
    await Promise.resolve();
    expect(settled).toBe(false);
    runAll();
    await heard;
    expect(batches).toEqual([[day(2)]]);
  });

  it("settles a command once the page has run the view its update sent", async () => {
    const { batches, post, runAll } = page();
    post.post(view);
    let settled = false;
    const heard = post.heard().then(() => (settled = true));
    await Promise.resolve();
    await Promise.resolve();
    expect(settled).toBe(false);
    runAll();
    await heard;
    expect(batches).toEqual([[view]]);
  });

  it("settles even when the page could not be told", async () => {
    const post = new EventPost(() => Promise.reject(new Error("the page is gone")));
    post.post(day(2));
    await expect(post.heard()).resolves.toBeUndefined();
  });
});
