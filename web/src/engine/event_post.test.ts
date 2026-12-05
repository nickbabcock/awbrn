import { describe, expect, it } from "vitest";
import type { GameEvent } from "#/wasm/awbrn_wasm.js";
import { EventPost } from "./event_post.ts";

const day = (day: number) => ({ type: "NewDay", day }) as GameEvent;
const view = { type: "BoardView" } as GameEvent;

/** A page that runs each batch when told to, as one across the worker does. */
function page() {
  const batches: GameEvent[][] = [];
  const runs: (() => void)[] = [];
  const post = new EventPost(
    (events) =>
      new Promise<void>((resolve) =>
        runs.push(() => {
          batches.push(events);
          resolve();
        }),
      ),
  );
  const runAll = () => {
    for (const run of runs.splice(0)) run();
  };
  return { batches, post, runAll, runs };
}

describe("EventPost", () => {
  it("sends one update's events together, and the view at once", async () => {
    const { batches, post, runAll } = page();
    post.post(day(2));
    post.post(view);
    post.post(day(3));
    await Promise.resolve();
    runAll();
    expect(batches).toEqual([[view], [day(2), day(3)]]);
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
