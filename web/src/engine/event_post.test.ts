import { describe, expect, it } from "vitest";
import type { GameEvent } from "#/wasm/awbrn_wasm.js";
import { EventPost, type BoardNews } from "./event_post.ts";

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
  const told: BoardNews[] = [];
  const runs: (() => void)[] = [];
  const post = new EventPost(
    (news) =>
      new Promise<void>((resolve) =>
        runs.push(() => {
          told.push(news);
          if ("board" in news) {
            generations.push(news.board);
            batches.push(news.events);
          }
          resolve();
        }),
      ),
  );
  const runAll = () => {
    for (const run of runs.splice(0)) run();
  };
  return { batches, generations, post, runAll, runs, told };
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
    await Promise.resolve();
    runAll();
    expect(batches).toEqual([[day(2)], [failed(6)]]);
    expect(generations).toEqual([0, 6]);
  });

  it("hears nothing more of a board that failed after it opened, until the next opens", async () => {
    const { post, runAll, told } = page();
    post.post(opened(4));
    post.post(day(1));
    // The match's position could not be set up on the board as it was built.
    post.post(failed(4));
    post.post(day(2));
    post.post(view);
    post.asked(5);
    post.post(opened(5));
    post.post(day(3));
    await Promise.resolve();
    runAll();
    expect(told).toEqual([
      { board: 4, events: [opened(4), day(1)] },
      { board: 4, events: [failed(4)] },
      { asked: 5 },
      { board: 5, events: [opened(5), day(3)] },
    ]);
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

  it("marks the board taken in order with the events, and drops what the last board says after", async () => {
    const { post, runAll, told } = page();
    post.post(day(2));
    post.asked(3);
    post.post(day(9));
    post.post(view);
    post.post(opened(3));
    post.post(day(1));
    await Promise.resolve();
    runAll();
    expect(told).toEqual([
      { board: 0, events: [day(2)] },
      { asked: 3 },
      { board: 3, events: [opened(3), day(1)] },
    ]);
  });

  it("hears a board that failed in place of the one asked for, and nothing between", async () => {
    const { post, runAll, told } = page();
    post.asked(2);
    post.post(day(9));
    post.post(failed(2));
    post.post(day(1));
    await Promise.resolve();
    runAll();
    expect(told).toEqual([{ asked: 2 }, { board: 2, events: [failed(2)] }]);
  });

  it("hears nothing more of a board left for none until the next opens", async () => {
    const { post, runAll, told } = page();
    post.post(opened(1));
    post.asked(2);
    post.post(day(9));
    post.post(view);
    post.asked(3);
    post.post(opened(3));
    await Promise.resolve();
    runAll();
    expect(told).toEqual([
      { board: 1, events: [opened(1)] },
      { asked: 2 },
      { asked: 3 },
      { board: 3, events: [opened(3)] },
    ]);
  });

  it("says whether a number is newer than every board taken, which the worker asks first", () => {
    const { post } = page();
    expect(post.isNewest(1)).toBe(true);
    post.asked(5);
    expect(post.isNewest(4)).toBe(false);
    expect(post.isNewest(5)).toBe(false);
    expect(post.isNewest(6)).toBe(true);
  });

  it("settles a command once the page has run the mark of a board taken", async () => {
    const { post, runAll } = page();
    post.asked(1);
    let settled = false;
    const heard = post.heard().then(() => (settled = true));
    await Promise.resolve();
    expect(settled).toBe(false);
    runAll();
    await heard;
    expect(settled).toBe(true);
  });

  it("settles even when the page could not be told", async () => {
    const post = new EventPost(() => Promise.reject(new Error("the page is gone")));
    post.post(day(2));
    await expect(post.heard()).resolves.toBeUndefined();
  });
});
