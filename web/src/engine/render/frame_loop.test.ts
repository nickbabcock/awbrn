import { describe, expect, it } from "vitest";
import { editorFixture, fixtureDrain } from "../../../test/draw_list_fixture.ts";
import { ModelBackend } from "./draw_list/applier.ts";
import type { DrawListFrame } from "./draw_list/protocol.ts";
import { FrameLoop } from "./frame_loop.ts";

function harness({ presenter = true, frames = editorFixture.frames.map(fixtureDrain) } = {}) {
  const calls: string[] = [];
  let next = 0;
  const memory = { buffer: new ArrayBuffer(0) };
  const frameTimes: (number | undefined)[] = [];
  const engine = {
    update: () => calls.push(`update@${frameTimes.at(-1) ?? "clock"}`),
    // Like the engine, refuses what it cannot step by.
    set_frame_time: (seconds?: number) => {
      if (seconds !== undefined && !(seconds >= 0 && seconds <= 1)) {
        throw new RangeError(`A frame time of ${seconds}`);
      }
      frameTimes.push(seconds);
    },
    drain_draw_list: (): DrawListFrame => {
      calls.push("drain");
      const { drain, memory: drained } = frames[Math.min(next++, frames.length - 1)];
      memory.buffer = drained.buffer;
      return drain;
    },
  };
  let visible = true;
  const input = {
    drain: () => calls.push("input"),
    shouldUpdate: () => visible,
  };
  const ticks: (() => void)[] = [];
  const crashes: unknown[] = [];
  const model = Object.assign(new ModelBackend(), { render: () => calls.push("render") });
  const loop = new FrameLoop({
    engine,
    memory,
    input,
    presenter: presenter ? model : undefined,
    onCrash: (error) => crashes.push(error),
    requestFrame: (callback) => ticks.push(callback),
  });
  const tick = () => ticks.shift()!();
  return {
    loop,
    input,
    calls,
    crashes,
    tick,
    model,
    frameTimes,
    hide: (hidden: boolean) => (visible = !hidden),
  };
}

/** Lets the promises a frame settled run on. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("FrameLoop", () => {
  it("reads input, updates, applies the drain and shows it, each animation frame", () => {
    const { loop, calls, tick, model } = harness();
    const counted: number[] = [];
    loop.onFrame((frame) => counted.push(frame));
    loop.start();
    tick();
    tick();
    expect(calls).toEqual([
      "input",
      "update@clock",
      "drain",
      "render",
      "input",
      "update@clock",
      "drain",
      "render",
    ]);
    expect(model.nodes.size).toBeGreaterThan(0);
    expect(counted).toEqual([1, 2]);
    expect(loop.frames).toBe(2);
  });

  it("only updates when Bevy draws itself", () => {
    const { loop, calls, tick } = harness({ presenter: false });
    loop.start();
    tick();
    expect(calls).toEqual(["input", "update@clock"]);
  });

  it("holds while the page is hidden or paused, reading input still", () => {
    const { loop, calls, tick, hide } = harness();
    loop.start();
    hide(true);
    tick();
    hide(false);
    loop.setPaused(true);
    tick();
    expect(calls).toEqual(["input", "input"]);
    loop.drawFrame();
    expect(calls.slice(2, 4)).toEqual(["update@clock", "drain"]);
  });

  it("settles a waiting call once its frame is shown", async () => {
    const { loop, tick } = harness();
    loop.start();
    let shown = false;
    const waiting = loop.nextFrame().then(() => (shown = true));
    await Promise.resolve();
    expect(shown).toBe(false);
    tick();
    await waiting;
    expect(shown).toBe(true);

    const flushed = loop.nextFrame();
    loop.flushAwaiting();
    await flushed;
    expect(loop.frames).toBe(2);
    loop.flushAwaiting();
    expect(loop.frames).toBe(2);
  });

  it("has a call a listener makes wait for the next frame", async () => {
    const { loop, tick } = harness();
    loop.start();
    let made: Promise<unknown> | undefined;
    let shown = false;
    const stop = loop.onFrame(() => {
      made ??= loop.nextFrame().then(() => (shown = true));
    });
    tick();
    await Promise.resolve();
    expect(shown).toBe(false);
    stop();
    tick();
    await made;
    expect(shown).toBe(true);
    expect(loop.frames).toBe(2);
  });

  it("tells listeners whether the drain held anything new", () => {
    const quiet = fixtureDrain({ changes: [], changed: [], nodes: [] });
    const { loop, tick } = harness({ frames: [fixtureDrain(editorFixture.frames[0]!), quiet] });
    const changed: boolean[] = [];
    loop.onFrame((_, info) => changed.push(info.changed));
    loop.start();
    tick();
    tick();
    expect(changed).toEqual([true, false]);
  });

  it("steps a paused loop on the next animation frame, and times its frames", async () => {
    const { loop, calls, tick } = harness();
    loop.start();
    loop.setPaused(true);
    tick();
    expect(calls).toEqual(["input"]);
    const stepped = loop.stepOnNextFrame();
    tick();
    await expect(stepped).resolves.toBe(1);
    tick();
    expect(calls).toEqual(["input", "input", "update@clock", "drain", "render", "input"]);
    expect(loop.timings.summary().frames).toBe(1);
  });

  it("runs a step at its own frame time, and keeps the loop's", async () => {
    const { loop, calls, tick, frameTimes } = harness();
    loop.start();
    loop.setPaused(true);
    loop.setFrameTime(1 / 60);
    const still = loop.stepOnNextFrame({ frameTime: 0 });
    const stepped = loop.stepOnNextFrame();
    tick();
    tick();
    await expect(still).resolves.toBe(1);
    await expect(stepped).resolves.toBe(2);
    expect(calls.filter((call) => call.startsWith("update"))).toEqual([
      "update@0",
      `update@${1 / 60}`,
    ]);
    expect(frameTimes).toEqual([1 / 60, 0, 1 / 60]);
    expect(loop.frameTime).toBe(1 / 60);

    loop.setFrameTime(null);
    loop.stepOnNextFrame({ frameTime: 0 });
    tick();
    expect(calls.at(-3)).toBe("update@0");
    expect(frameTimes.at(-1)).toBeUndefined();
    expect(loop.frameTime).toBeNull();
  });

  it("keeps its frame time when the engine refuses one, and steps on after", async () => {
    const { loop, calls, tick, frameTimes } = harness();
    loop.start();
    loop.setPaused(true);
    loop.setFrameTime(1 / 60);
    expect(() => loop.setFrameTime(5)).toThrow(RangeError);
    expect(loop.frameTime).toBe(1 / 60);

    const refused = loop.stepOnNextFrame({ frameTime: Number.NaN });
    const next = loop.stepOnNextFrame({ frameTime: 0 });
    tick();
    await expect(refused).rejects.toThrow(RangeError);
    tick();
    await expect(next).resolves.toBe(1);
    expect(calls.filter((call) => call.startsWith("update"))).toEqual(["update@0"]);
    expect(frameTimes).toEqual([1 / 60, 0, 1 / 60]);
  });

  it("asks for the next frame even when one throws", () => {
    const { loop, tick, model } = harness();
    loop.start();
    const upsert = model.upsertNode.bind(model);
    model.upsertNode = () => {
      throw new Error("a bad node");
    };
    expect(tick).toThrow("a bad node");
    model.upsertNode = upsert;
    tick();
    expect(loop.frames).toBe(1);
  });

  it("reports an engine that throws at the input it is handed, before any frame", () => {
    const { loop, input, calls, crashes, tick } = harness();
    const borrowed = new Error("recursive use of an object");
    input.drain = () => {
      throw borrowed;
    };
    loop.start();
    expect(tick).toThrow(borrowed);
    expect(crashes).toEqual([borrowed]);
    expect(calls).toEqual([]);
  });

  it("runs a step's `before` just ahead of its own frame", async () => {
    const { loop, calls, tick } = harness();
    loop.start();
    loop.setPaused(true);
    const first = loop.stepOnNextFrame({ before: () => calls.push("before 1") });
    const second = loop.stepOnNextFrame({ before: () => calls.push("before 2") });
    tick();
    tick();
    await Promise.all([first, second]);
    expect(calls).toEqual([
      "input",
      "before 1",
      "update@clock",
      "drain",
      "render",
      "input",
      "before 2",
      "update@clock",
      "drain",
      "render",
    ]);
  });

  it("asks nothing of a step's frame when its frame time is refused", async () => {
    const { loop, calls, tick } = harness();
    loop.start();
    loop.setPaused(true);
    const refused = loop.stepOnNextFrame({ frameTime: 5, before: () => calls.push("before") });
    tick();
    await expect(refused).rejects.toThrow(RangeError);
    expect(calls).toEqual(["input"]);
  });

  it("steps a count of frames, each once what it was asked to do is done, then resumes", async () => {
    const { loop, calls, tick } = harness();
    loop.start();
    await expect(loop.stepFrames(1.5)).rejects.toThrow(RangeError);
    expect(loop.paused).toBe(false);

    const before: number[] = [];
    let done!: () => void;
    const stepping = loop.stepFrames(2, 1 / 30, () => {
      before.push(loop.frames);
      return new Promise<void>((resolve) => (done = resolve));
    });
    expect(loop.paused).toBe(true);
    tick();
    // The next step waits on what the first was asked to do.
    await settle();
    tick();
    expect(loop.frames).toBe(1);
    done();
    await settle();
    tick();
    done();
    await stepping;
    expect(before).toEqual([0, 1]);
    expect(calls.filter((call) => call.startsWith("update"))).toEqual([
      `update@${1 / 30}`,
      `update@${1 / 30}`,
    ]);

    loop.resume();
    tick();
    expect(calls.filter((call) => call.startsWith("update")).at(-1)).toBe("update@clock");
    expect(loop.frames).toBe(3);
  });

  it("pauses at a frame time that every frame drawn meanwhile moves by", async () => {
    const { loop, calls, tick } = harness();
    loop.start();
    expect(() => loop.pauseAt(5)).toThrow(RangeError);
    expect(loop.paused).toBe(false);
    expect(loop.frameTime).toBeNull();

    loop.pauseAt(1 / 60);
    expect(loop.paused).toBe(true);
    const stepped = loop.stepOnNextFrame({ frameTime: 1 / 60 });
    tick();
    await stepped;
    // A jump shown at once, and a step, between the stepped frames.
    const jumped = loop.nextFrame();
    loop.flushAwaiting();
    await jumped;
    loop.drawFrame();
    tick();
    expect(calls.filter((call) => call.startsWith("update"))).toEqual([
      `update@${1 / 60}`,
      `update@${1 / 60}`,
      `update@${1 / 60}`,
    ]);
    expect(loop.frames).toBe(3);
  });

  it("rejects a step that fails, leaving what it started to settle unreported", async () => {
    const { loop, tick } = harness();
    loop.start();
    loop.drawFrame = () => {
      throw new Error("lost context");
    };
    let fail!: (error: Error) => void;
    const stepping = loop.stepFrames(2, 1 / 60, () => new Promise((_, reject) => (fail = reject)));
    tick();
    await expect(stepping).rejects.toThrow("lost context");
    fail(new Error("no comparison"));
    await settle();
  });
});
