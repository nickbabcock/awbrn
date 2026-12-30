import { exports } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { startDurableObjectBeforeTests } from "../../test/durable_objects.ts";
import {
  AWBW_GATEWAY_BUSY_HEADER,
  AWBW_REQUESTER_HEADER,
  AWBW_USER_AGENT,
  type AwbwGatewayDurableObject,
  MAX_QUEUED_REQUESTS,
  QUEUE_DEADLINE_MS,
} from "./awbw_gateway.ts";

startDurableObjectBeforeTests(exports.AwbwGatewayDurableObject);

/** A fetch to AWBW that has not answered yet. */
interface HeldFetch {
  url: string;
  headers: Headers;
  answer: (body?: string) => void;
}

/** Hold every fetch to AWBW until the test answers it. */
function holdFetches(): HeldFetch[] {
  const held: HeldFetch[] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(
    (input, init) =>
      new Promise<Response>((resolve) => {
        held.push({
          url: String(input),
          headers: new Headers(init?.headers),
          answer: (body = "ok") => resolve(new Response(body)),
        });
      }),
  );
  return held;
}

async function until(condition: () => boolean): Promise<void> {
  const deadline = Date.now() + 3_000;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error("timed out waiting");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

/** The map id an AWBW map fetch asked for. */
function mapIdOf(fetched: HeldFetch): number {
  return Number(new URL(fetched.url).searchParams.get("maps_id"));
}

/** Ask the gateway for a page as a requester. */
function ask(
  gateway: AwbwGatewayDurableObject,
  path: string,
  requester: string,
): Promise<Response> {
  const response = gateway.fetch(
    new Request(`https://awbw-gateway/${path}`, {
      headers: { [AWBW_REQUESTER_HEADER]: requester },
    }),
  );
  response.catch(() => {});
  return response;
}

/** Run a test in a gateway of its own. */
function inGateway(test: (gateway: AwbwGatewayDurableObject) => Promise<void>): Promise<void> {
  const stub = exports.AwbwGatewayDurableObject.getByName(crypto.randomUUID());
  return runInDurableObject(stub, (instance: AwbwGatewayDurableObject) => test(instance));
}

/** Answer held fetches, including ones that start while this runs, until all asks settle. */
async function settle(held: HeldFetch[], asks: Promise<Response>[]): Promise<void> {
  let done = false;
  const all = Promise.allSettled(asks).then(() => {
    done = true;
  });
  let answered = 0;
  while (!done) {
    while (answered < held.length) held[answered++]!.answer();
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  await all;
}

/**
 * End a test with fetches still queued: move the clock past every deadline and
 * answer what is running, so the gateway drops the rest rather than fetching
 * from AWBW once the stub is gone.
 */
async function drain(held: HeldFetch[], asks: Promise<Response>[]): Promise<void> {
  vi.spyOn(Date, "now").mockReturnValue(Date.now() + 60 * QUEUE_DEADLINE_MS);
  await settle(held, asks);
}

describe("AWBW gateway", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("names the site in the User-Agent of every AWBW fetch", async () => {
    const held = holdFetches();
    await inGateway(async (gateway) => {
      const asked = ask(gateway, "map/12", "ip:203.0.113.9");
      await until(() => held.length === 1);
      held[0]!.answer('{"ok":true}');

      expect(await (await asked).text()).toBe('{"ok":true}');
      expect(held[0]!.url).toBe("https://awbw.amarriner.com/api/map/map_info.php?maps_id=12");
      expect(held[0]!.headers.get("User-Agent")).toBe(AWBW_USER_AGENT);
    });
  });

  it("fetches a page once for everyone who asks for it at the same time", async () => {
    const held = holdFetches();
    await inGateway(async (gateway) => {
      const asks = ["ip:a", "ip:b", "ip:c"].map((requester) =>
        ask(gateway, "smallmap/5", requester),
      );
      await until(() => held.length === 1);
      held[0]!.answer("picture");

      for (const asked of asks) expect(await (await asked).text()).toBe("picture");
      expect(held).toHaveLength(1);
    });
  });

  it("serves all of one requester's pages when nobody else is waiting", async () => {
    const held = holdFetches();
    await inGateway(async (gateway) => {
      // A replay asks for the map, its picture and every player's name at once.
      const asks = [
        "map/1",
        "smallmap/1",
        ...Array.from({ length: 6 }, (_, index) => `user/${index + 1}`),
      ].map((path) => ask(gateway, path, "ip:replay"));

      await settle(held, asks);
      for (const asked of asks) expect((await asked).status).toBe(200);
      expect(held).toHaveLength(8);
    });
  });

  it("starts a newcomer's page before the rest of another requester's backlog", async () => {
    const held = holdFetches();
    await inGateway(async (gateway) => {
      const backlog = Array.from({ length: 6 }, (_, index) =>
        ask(gateway, `map/${index + 1}`, "ip:greedy"),
      );
      await until(() => held.length === 2);

      const newcomer = ask(gateway, "map/99", "ip:polite");
      await settle(held, [...backlog, newcomer]);

      expect(held.map(mapIdOf)).toEqual([1, 2, 99, 3, 4, 5, 6]);
    });
  });

  it("gives a newcomer at a full queue the place of the largest holder's newest page", async () => {
    const held = holdFetches();
    await inGateway(async (gateway) => {
      const running = [ask(gateway, "map/1", "ip:x"), ask(gateway, "map/2", "ip:y")];
      await until(() => held.length === 2);

      const backlog = Array.from({ length: MAX_QUEUED_REQUESTS }, (_, index) =>
        ask(gateway, `map/${index + 100}`, "ip:greedy"),
      );
      // The holder of the most gains nothing by asking again.
      expect((await ask(gateway, "map/999", "ip:greedy")).status).toBe(503);

      const newcomer = ask(gateway, "map/42", "ip:polite");
      const evicted = await backlog.at(-1)!;
      expect(evicted.status).toBe(503);
      expect(evicted.headers.get("Retry-After")).toBe("1");

      // Neither had been served, so the older page goes first and the
      // newcomer's next, ahead of the rest of the backlog.
      held[0]!.answer();
      held[1]!.answer();
      await until(() => held.length === 4);
      expect(held.slice(2).map(mapIdOf)).toEqual([100, 42]);

      await drain(held, [...running, ...backlog, newcomer]);
      expect((await newcomer).status).toBe(200);
    });
  });

  it("never drops a page someone else is also waiting on to make room", async () => {
    const held = holdFetches();
    await inGateway(async (gateway) => {
      const running = [ask(gateway, "map/1", "ip:x"), ask(gateway, "map/2", "ip:y")];
      await until(() => held.length === 2);

      const backlog = Array.from({ length: MAX_QUEUED_REQUESTS }, (_, index) =>
        ask(gateway, `map/${index + 100}`, "ip:greedy"),
      );
      const newest = 100 + MAX_QUEUED_REQUESTS - 1;
      const joined = ask(gateway, `map/${newest}`, "ip:light");

      const settled = new Set<Promise<Response>>();
      for (const asked of [backlog.at(-1)!, joined]) {
        void asked.finally(() => settled.add(asked));
      }

      const newcomer = ask(gateway, "map/42", "ip:polite");
      expect((await backlog.at(-2)!).status).toBe(503);
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(settled.has(backlog.at(-1)!)).toBe(false);
      expect(settled.has(joined)).toBe(false);

      await drain(held, [...running, ...backlog, joined, newcomer]);
    });
  });

  it("makes room from the next largest holder when the largest holds only shared pages", async () => {
    const held = holdFetches();
    await inGateway(async (gateway) => {
      const running = [ask(gateway, "map/1", "ip:x"), ask(gateway, "map/2", "ip:y")];
      await until(() => held.length === 2);

      const shared = Array.from({ length: 10 }, (_, index) =>
        ask(gateway, `map/${index + 100}`, "ip:greedy"),
      );
      const joined = shared.map((_, index) => ask(gateway, `map/${index + 100}`, "ip:light"));
      const other = Array.from({ length: MAX_QUEUED_REQUESTS - 10 }, (_, index) =>
        ask(gateway, `map/${index + 200}`, "ip:other"),
      );

      const newcomer = ask(gateway, "map/42", "ip:polite");
      expect((await other.at(-1)!).status).toBe(503);

      await drain(held, [...running, ...shared, ...joined, ...other, newcomer]);
    });
  });

  it("does not take AWBW's own busy-looking answer for the gateway's", async () => {
    await inGateway(async (gateway) => {
      vi.spyOn(globalThis, "fetch").mockResolvedValue(
        new Response("down", {
          status: 503,
          headers: { [AWBW_GATEWAY_BUSY_HEADER]: "1", "Retry-After": "120" },
        }),
      );

      const response = await ask(gateway, "user/7", "ip:a");

      expect(response.status).toBe(503);
      expect(response.headers.has(AWBW_GATEWAY_BUSY_HEADER)).toBe(false);
    });
  });

  it("says busy when the queue is full of even shares", async () => {
    const held = holdFetches();
    await inGateway(async (gateway) => {
      const running = [ask(gateway, "map/1", "ip:x"), ask(gateway, "map/2", "ip:y")];
      await until(() => held.length === 2);

      const queued = Array.from({ length: MAX_QUEUED_REQUESTS }, (_, index) =>
        ask(gateway, `map/${index + 100}`, `ip:${index}`),
      );
      const refused = await ask(gateway, "map/999", "ip:late");
      expect(refused.status).toBe(503);

      await drain(held, [...running, ...queued]);
    });
  });
});

describe("AWBW gateway, through its stub", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  /** Ask through the stub, as the worker does, with a way to give up as the worker does. */
  function askStub(stub: DurableObjectStub, path: string, requester: string) {
    const controller = new AbortController();
    const response = stub.fetch(`https://awbw-gateway/${path}`, {
      headers: { [AWBW_REQUESTER_HEADER]: requester },
      signal: controller.signal,
    });
    response.catch(() => {});
    return { response, giveUp: () => controller.abort() };
  }

  /** Answer a held fetch in the gateway's own context, where its response is read. */
  function answerIn(stub: DurableObjectStub, fetched: HeldFetch, body?: string): Promise<void> {
    return runInDurableObject(stub, () => fetched.answer(body));
  }

  /** The deadlines of the fetches waiting to start. */
  function queuedDeadlines(stub: DurableObjectStub): Promise<number[]> {
    return runInDurableObject(stub, (instance: AwbwGatewayDurableObject) =>
      (instance as unknown as { pending: { deadline: number }[] }).pending.map(
        ({ deadline }) => deadline,
      ),
    );
  }

  async function eventually(condition: () => Promise<boolean>): Promise<void> {
    const deadline = Date.now() + 3_000;
    while (!(await condition())) {
      if (Date.now() > deadline) throw new Error("timed out waiting");
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }

  it("never fetches a queued page once its callers' deadline has passed", async () => {
    const held = holdFetches();
    const stub = exports.AwbwGatewayDurableObject.getByName(crypto.randomUUID());
    const running = [askStub(stub, "map/1", "ip:x"), askStub(stub, "map/2", "ip:y")];
    await until(() => held.length === 2);

    const abandoned = askStub(stub, "map/3", "ip:a");
    await eventually(async () => (await queuedDeadlines(stub)).length === 1);
    // The worker gives up, and nothing of that reaches the gateway.
    abandoned.giveUp();
    await expect(abandoned.response).rejects.toThrow();

    const now = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(now + QUEUE_DEADLINE_MS + 1);
    await answerIn(stub, held[0]!);
    await answerIn(stub, held[1]!);
    await Promise.all(running.map(({ response }) => response));

    expect(await queuedDeadlines(stub)).toEqual([]);
    const after = askStub(stub, "map/4", "ip:b");
    await until(() => held.length === 3);
    await answerIn(stub, held[2]!);
    await after.response;
    expect(held.map(mapIdOf)).toEqual([1, 2, 4]);
  });

  it("keeps a queued page for a later caller of the same page", async () => {
    const held = holdFetches();
    const stub = exports.AwbwGatewayDurableObject.getByName(crypto.randomUUID());
    const running = [askStub(stub, "map/1", "ip:x"), askStub(stub, "map/2", "ip:y")];
    await until(() => held.length === 2);

    const start = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(start);
    const first = askStub(stub, "map/3", "ip:a");
    await eventually(async () => (await queuedDeadlines(stub)).length === 1);
    clock.mockReturnValue(start + QUEUE_DEADLINE_MS - 1_000);
    const later = askStub(stub, "map/3", "ip:b");
    const extended = start + 2 * QUEUE_DEADLINE_MS - 1_000;
    await eventually(async () => (await queuedDeadlines(stub))[0] === extended);
    first.giveUp();

    clock.mockReturnValue(start + QUEUE_DEADLINE_MS + 1);
    await answerIn(stub, held[0]!);
    await until(() => held.length === 3);
    await answerIn(stub, held[2]!, "three");

    expect(await (await later.response).text()).toBe("three");
    await answerIn(stub, held[1]!);
    await Promise.all(running.map(({ response }) => response));
  });
});
