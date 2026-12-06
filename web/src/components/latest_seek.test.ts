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
