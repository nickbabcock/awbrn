import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LatestSeek, type LatestSeekOptions } from "./latest_seek";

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
  const GAP = 100;

  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  /** Let time pass on a page too busy to run its timers. */
  const stall = (ms: number) => vi.setSystemTime(Date.now() + ms);

  function gapped(options: LatestSeekOptions<number | null> = {}) {
    const sent: (number | null)[] = [];
    const heard: boolean[] = [];
    const seek = new LatestSeek<number | null>(
      (target) => {
        sent.push(target);
        return true;
      },
      (inFlight) => heard.push(inFlight),
      { window: 3, supersedes: (target) => target === null, minGapMs: GAP, ...options },
    );
    /** Ask, and be answered at once. */
    const ask = (target: number) => {
      seek.request(target);
      if (seek.flying) seek.settle();
    };
    return { seek, sent, heard, ask };
  }

  it("holds back a drag answered at once, and sends the newest moment each time", () => {
    const { sent, ask } = gapped();
    for (let moment = 0; moment < 10; moment += 1) {
      ask(moment);
      vi.advanceTimersByTime(30);
    }
    vi.advanceTimersByTime(GAP);
    expect(sent).toEqual([0, 3, 6, 9]);
  });

  it("counts a target waiting out the gap as in flight, so the keys stay busy", () => {
    const { seek, heard, ask } = gapped();
    ask(1);
    seek.request(2);
    expect(heard).toEqual([true, false, true]);
    vi.advanceTimersByTime(GAP);
    seek.settle();
    expect(heard).toEqual([true, false, true, false]);
  });

  it("never holds back the way out, and drops what was waiting", () => {
    const { seek, sent, heard, ask } = gapped();
    ask(1);
    seek.request(2);
    seek.request(null);
    seek.settle();
    expect(heard.at(-1)).toBe(false);
    vi.advanceTimersByTime(GAP);
    expect(sent).toEqual([1, null]);
  });

  it("sends no older target after a newer one when the timer runs late", () => {
    const { seek, sent, heard, ask } = gapped();
    ask(10);
    seek.request(11);
    stall(GAP + 20);
    ask(20);
    expect(heard.at(-1)).toBe(false);
    vi.advanceTimersByTime(GAP);
    expect(sent).toEqual([10, 20]);
  });

  it("takes a step waiting out the gap into the one sent past it", () => {
    const { seek, sent, ask } = gapped({ merge: (waiting, next) => waiting! + next! });
    ask(1);
    seek.request(2);
    stall(GAP + 20);
    seek.request(3);
    expect(sent).toEqual([1, 5]);
  });

  it("sends nothing waiting once it has been reset", () => {
    const { seek, sent, heard, ask } = gapped();
    ask(1);
    seek.request(2);
    seek.reset();
    expect(heard.at(-1)).toBe(false);
    vi.advanceTimersByTime(GAP);
    expect(sent).toEqual([1]);
  });
});
