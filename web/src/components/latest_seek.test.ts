import { describe, expect, it } from "vitest";
import { LatestSeek } from "./latest_seek";

function host(isOpen = () => true) {
  const sent: (number | null)[] = [];
  const seek = new LatestSeek<number | null>((target) => {
    if (!isOpen()) return false;
    sent.push(target);
    return true;
  });
  return { seek, sent };
}

describe("pacing a dragged scrubber's seeks", () => {
  it("keeps one seek in flight and sends only the newest target behind it", () => {
    const { seek, sent } = host();
    seek.request(3);
    seek.request(4);
    seek.request(5);
    seek.request(6);
    expect(sent).toEqual([3]);

    seek.settle();
    expect(sent).toEqual([3, 6]);

    seek.settle();
    expect(sent).toEqual([3, 6]);
  });

  it("sends nothing more when the board already went where the thumb is", () => {
    const { seek, sent } = host();
    seek.request(3);
    seek.request(5);
    seek.request(3);
    seek.settle();
    expect(sent).toEqual([3]);
    expect(seek.flying).toBeNull();
  });

  it("lets a return to the end replace a moment still waiting", () => {
    const { seek, sent } = host();
    seek.request(3);
    seek.request(5);
    seek.request(null);
    seek.settle();
    expect(sent).toEqual([3, null]);
  });

  it("sends nothing waiting once it has been reset", () => {
    const { seek, sent } = host();
    seek.request(3);
    seek.request(5);
    seek.reset();
    seek.settle();
    expect(sent).toEqual([3]);
  });

  it("says when it stops having a seek out, so a let-go thumb knows to stop waiting", () => {
    const heard: boolean[] = [];
    const seek = new LatestSeek<number>(
      () => true,
      (inFlight) => heard.push(inFlight),
    );
    seek.request(3);
    seek.request(5);
    seek.settle();
    expect(heard.at(-1)).toBe(true);
    seek.settle();
    expect(heard.at(-1)).toBe(false);
    seek.request(7);
    seek.reset();
    expect(heard.at(-1)).toBe(false);
  });

  it("keeps a window of overlapping seeks out, and waits for all of them before one that cannot overlap", () => {
    const sent: (number | null)[] = [];
    const seek = new LatestSeek<number | null>(
      (target) => {
        sent.push(target);
        return true;
      },
      () => {},
      { window: 3, overlaps: (target) => target !== null },
    );
    seek.request(1);
    seek.request(2);
    seek.request(3);
    seek.request(4);
    seek.request(null);
    expect(sent).toEqual([1, 2, 3]);
    expect(seek.flying).toEqual({ target: 1 });

    seek.settle();
    seek.settle();
    expect(sent).toEqual([1, 2, 3]);
    seek.settle();
    expect(sent).toEqual([1, 2, 3, null]);
  });

  it("counts a refusal as the oldest seek's answer and keeps the others out", () => {
    const sent: (number | null)[] = [];
    const seek = new LatestSeek<number | null>(
      (target) => {
        sent.push(target);
        return true;
      },
      () => {},
      { window: 3, overlaps: (target) => target !== null },
    );
    seek.request(40);
    seek.request(45);
    seek.request(null);
    seek.fail();
    expect(seek.flying).toEqual({ target: 45 });

    seek.request(null);
    seek.settle();
    expect(sent).toEqual([40, 45, null]);
  });

  it("counts a relative move from where the board is going, not where it is", () => {
    const seek = new LatestSeek<number>(
      () => true,
      () => {},
      { window: 2, overlaps: () => true },
    );
    seek.request(1);
    seek.request(2);
    expect([seek.flying, seek.newest]).toEqual([{ target: 1 }, { target: 2 }]);
    seek.request(3);
    expect(seek.newest).toEqual({ target: 3 });
    seek.settle();
    seek.settle();
    expect(seek.newest).toEqual({ target: 3 });
    seek.settle();
    expect(seek.newest).toBeNull();
  });

  it("is not left waiting on a seek that never got out", () => {
    let isOpen = false;
    const { seek, sent } = host(() => isOpen);
    seek.request(3);
    expect(seek.flying).toBeNull();

    isOpen = true;
    seek.request(4);
    expect(sent).toEqual([4]);
  });

  it("counts every step pressed while one is out, and lets a seek to a place replace them", () => {
    type Move = number | { delta: number };
    const sent: Move[] = [];
    const seek = new LatestSeek<Move>(
      (target) => {
        sent.push(target);
        return true;
      },
      () => {},
      {
        merge: (waiting, next) =>
          typeof waiting === "object" && typeof next === "object"
            ? { delta: waiting.delta + next.delta }
            : null,
      },
    );
    seek.request({ delta: 1 });
    for (let press = 0; press < 49; press += 1) seek.request({ delta: 1 });
    seek.settle();
    expect(sent).toEqual([{ delta: 1 }, { delta: 49 }]);

    seek.request({ delta: 1 });
    seek.request({ delta: -1 });
    seek.request({ delta: 1 });
    seek.settle();
    expect(sent.at(-1)).toEqual({ delta: 1 });

    seek.request({ delta: 1 });
    seek.request({ delta: 1 });
    seek.request(7);
    seek.request({ delta: 1 });
    seek.settle();
    expect(sent.at(-1)).toEqual({ delta: 1 });
    seek.request(9);
    seek.request({ delta: 1 });
    seek.request(3);
    seek.settle();
    expect(sent.at(-1)).toEqual(3);
  });
});

describe("seeks numbered for their answers", () => {
  function numbered() {
    const ids: number[] = [];
    const seek = new LatestSeek<number>(
      (_target, id) => {
        ids.push(id);
        return true;
      },
      () => {},
      { window: 3, overlaps: () => true },
    );
    return { seek, ids };
  }

  it("settles the seek an answer names, and the ones before it as lost", () => {
    const { seek, ids } = numbered();
    seek.request(1);
    seek.request(2);
    seek.request(3);
    const [first, second, third] = ids;
    seek.settle(second);
    expect(seek.target(first!)).toBeUndefined();
    expect(seek.target(third!)).toBe(3);
    expect(seek.flying).toEqual({ target: 3 });
  });

  it("leaves everything out as it was for an answer to no seek out", () => {
    const { seek, ids } = numbered();
    seek.request(1);
    seek.settle(ids[0]! + 10);
    seek.fail(ids[0]! + 10);
    expect(seek.flying).toEqual({ target: 1 });
  });

  it("never gives a number again, so an answer to a seek dropped names none out", () => {
    const { seek, ids } = numbered();
    seek.request(1);
    seek.reset();
    seek.request(1);
    expect(ids[1]).not.toBe(ids[0]);
    expect(seek.target(ids[0]!)).toBeUndefined();
    expect(seek.target(ids[1]!)).toBe(1);
  });
});

describe("the least time between two seeks", () => {
  /** A clock the test moves by hand, running what waits on it as it passes. */
  function handClock() {
    let now = 0;
    let waits: { at: number; run: () => void }[] = [];
    return {
      now: () => now,
      after(ms: number, run: () => void) {
        const wait = { at: now + ms, run };
        waits.push(wait);
        return () => {
          waits = waits.filter((other) => other !== wait);
        };
      },
      advance(ms: number) {
        now += ms;
        const due = waits.filter((wait) => wait.at <= now);
        waits = waits.filter((wait) => wait.at > now);
        for (const wait of due) wait.run();
      },
      get waiting() {
        return waits.length;
      },
    };
  }

  function gapped(clock: ReturnType<typeof handClock>) {
    const sent: (number | null)[] = [];
    const heard: boolean[] = [];
    const seek = new LatestSeek<number | null>(
      (target) => {
        sent.push(target);
        return true;
      },
      (inFlight) => heard.push(inFlight),
      {
        window: 3,
        overlaps: (target) => target !== null,
        supersedes: (target) => target === null,
        minGapMs: 100,
        clock,
      },
    );
    return { seek, sent, heard };
  }

  it("asks a drag whose answers come back at once no oftener than the gap, the newest moment each time", () => {
    const clock = handClock();
    const { seek, sent } = gapped(clock);
    // Two seconds of a drag that crosses a moment every sixtieth of a
    // second, each answered as soon as it is asked.
    let moment = 0;
    for (let tick = 0; tick < 120; tick += 1) {
      seek.request(moment++);
      while (seek.flying !== null) seek.settle();
      clock.advance(1_000 / 60);
    }
    expect(sent.length).toBeLessThanOrEqual(21);
    expect(sent.length).toBeGreaterThanOrEqual(19);
    // Each one sent is the newest moment the thumb had crossed.
    expect(sent[1]).toBeGreaterThan(sent[0]!);
    clock.advance(100);
    expect(sent.at(-1)).toBe(moment - 1);
  });

  it("counts a target waiting out the gap as in flight, so the keys stay busy", () => {
    const clock = handClock();
    const { seek, sent, heard } = gapped(clock);
    seek.request(1);
    seek.settle();
    seek.request(2);
    expect(sent).toEqual([1]);
    expect(heard).toEqual([true, false, true]);
    clock.advance(100);
    expect(sent).toEqual([1, 2]);
    seek.settle();
    expect(heard.at(-1)).toBe(false);
  });

  it("never holds the way out for the gap, with nothing out, nor lets a later target take its place", () => {
    const clock = handClock();
    const { seek, sent } = gapped(clock);
    seek.request(1);
    seek.settle();
    seek.request(null);
    expect(sent).toEqual([1, null]);
    seek.request(2);
    seek.settle();
    clock.advance(100);
    expect(sent).toEqual([1, null, 2]);
  });

  it("never holds back the way out, and drops what was waiting with it", () => {
    const clock = handClock();
    const { seek, sent } = gapped(clock);
    seek.request(1);
    seek.request(2);
    expect(sent).toEqual([1]);
    seek.request(null);
    expect(sent).toEqual([1, null]);
    expect(clock.waiting).toBe(0);
    clock.advance(100);
    expect(sent).toEqual([1, null]);
  });

  it("sends nothing waiting once it has been reset", () => {
    const clock = handClock();
    const { seek, sent, heard } = gapped(clock);
    seek.request(1);
    seek.settle();
    seek.request(2);
    seek.reset();
    expect(clock.waiting).toBe(0);
    expect(heard.at(-1)).toBe(false);
    clock.advance(100);
    expect(sent).toEqual([1]);
  });

  it("waits nothing out with no gap set", () => {
    const sent: number[] = [];
    const seek = new LatestSeek<number>((target) => {
      sent.push(target);
      return true;
    });
    seek.request(1);
    seek.settle();
    seek.request(2);
    expect(sent).toEqual([1, 2]);
  });
});
