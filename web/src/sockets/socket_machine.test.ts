import { describe, expect, it } from "vitest";
import {
  DISABLED,
  retryDelay,
  socketStatus,
  socketStop,
  step,
  type SocketEvent,
  type SocketState,
} from "./socket_machine.ts";

type Stop = "stale" | "failed";
type State = SocketState<Stop>;

const CONNECTING: State = { phase: "connecting", retries: 2 };
const CONNECTED: State = { phase: "connected" };
const WAITING: State = { phase: "waiting", retries: 3 };
const STOPPED: State = { phase: "stopped", stop: "stale" };
const PHASES: Record<State["phase"], State> = {
  disabled: DISABLED,
  connecting: CONNECTING,
  connected: CONNECTED,
  waiting: WAITING,
  stopped: STOPPED,
};

/** The phase `event` leaves `phase` in, and the effects it asks for. */
function moves(phase: State["phase"], event: SocketEvent<Stop>): [string, string[]] {
  const { state, effects } = step(PHASES[phase], event);
  return [state.phase, effects.map((effect) => effect.type)];
}

describe("a socket the page wants", () => {
  it("opens a fresh one in place of whatever it had", () => {
    const enable = { type: "enable" } as const;
    expect(moves("disabled", enable)).toEqual(["connecting", ["open"]]);
    expect(moves("connecting", enable)).toEqual(["connecting", ["close", "open"]]);
    expect(moves("connected", enable)).toEqual(["connecting", ["close", "open"]]);
    expect(moves("waiting", enable)).toEqual(["connecting", ["cancel", "open"]]);
    expect(moves("stopped", enable)).toEqual(["connecting", ["open"]]);
    expect(step(WAITING, enable).state).toEqual({ phase: "connecting", retries: 0 });
  });

  it("lets go of it once the page wants none", () => {
    const disable = { type: "disable" } as const;
    expect(moves("disabled", disable)).toEqual(["disabled", []]);
    expect(moves("connecting", disable)).toEqual(["disabled", ["close"]]);
    expect(moves("connected", disable)).toEqual(["disabled", ["close"]]);
    expect(moves("waiting", disable)).toEqual(["disabled", ["cancel"]]);
    expect(moves("stopped", disable)).toEqual(["disabled", []]);
  });
});

describe("a socket that closes", () => {
  it("waits longer after each try that fails, counting from the last that opened", () => {
    const closed = { type: "closed", stop: null } as const;
    expect(step(CONNECTED, closed)).toEqual({
      state: { phase: "waiting", retries: 1 },
      effects: [{ type: "schedule", retries: 0 }],
    });
    expect(step(CONNECTING, closed)).toEqual({
      state: { phase: "waiting", retries: 3 },
      effects: [{ type: "schedule", retries: 2 }],
    });
    // The wait ran out: the next try keeps the count.
    expect(step(WAITING, { type: "retry" })).toEqual({
      state: { phase: "connecting", retries: 3 },
      effects: [{ type: "open" }],
    });
    expect(step(CONNECTING, { type: "opened" }).state).toEqual(CONNECTED);
  });

  it("stops for good when its close says why, and is not tried again", () => {
    const stale = { type: "closed", stop: "stale" } as const;
    expect(moves("connecting", stale)).toEqual(["stopped", []]);
    expect(moves("connected", stale)).toEqual(["stopped", []]);
    expect(socketStop(step(CONNECTED, stale).state)).toBe("stale");
    for (const event of [{ type: "retry" }, { type: "wake" }] as const) {
      expect(moves("stopped", event)).toEqual(["stopped", []]);
    }
  });

  it("is stopped by the page, and let go", () => {
    const failed = { type: "stop", stop: "failed" } as const;
    expect(moves("connected", failed)).toEqual(["stopped", ["close"]]);
    expect(moves("waiting", failed)).toEqual(["stopped", ["cancel"]]);
    expect(moves("disabled", failed)).toEqual(["disabled", []]);
    // The first stop is the one said.
    expect(step(STOPPED, failed).state).toBe(STOPPED);
  });

  it("is not heard once let go, nor while none is wanted", () => {
    for (const event of [{ type: "opened" }, { type: "closed", stop: "stale" }] as const) {
      for (const phase of ["disabled", "waiting", "stopped"] as const) {
        expect(moves(phase, event)).toEqual([phase, []]);
      }
    }
    expect(moves("connected", { type: "opened" })).toEqual(["connected", []]);
  });
});

describe("trying again now", () => {
  it("is the player's to ask past a backoff or a stop, but not with no socket wanted", () => {
    const reconnect = { type: "reconnect" } as const;
    expect(moves("stopped", reconnect)).toEqual(["connecting", ["open"]]);
    expect(moves("waiting", reconnect)).toEqual(["connecting", ["cancel", "open"]]);
    expect(moves("connected", reconnect)).toEqual(["connecting", ["close", "open"]]);
    expect(moves("disabled", reconnect)).toEqual(["disabled", []]);
  });

  it("is a wake's only for a socket that dropped, so a stop for good stands", () => {
    const wake = { type: "wake" } as const;
    expect(step(WAITING, wake)).toEqual({
      state: { phase: "connecting", retries: 0 },
      effects: [{ type: "cancel" }, { type: "open" }],
    });
    for (const phase of ["disabled", "connecting", "connected", "stopped"] as const) {
      expect(moves(phase, wake)).toEqual([phase, []]);
    }
  });
});

describe("what the page reads of a socket", () => {
  it("is its status, with one let go apart from one that failed", () => {
    expect(Object.values(PHASES).map(socketStatus)).toEqual([
      "disabled",
      "connecting",
      "connected",
      "disconnected",
      "disconnected",
    ]);
    expect(Object.values(PHASES).map(socketStop)).toEqual([null, null, null, null, "stale"]);
  });

  it("waits from a second, doubling to half a minute, give or take a fifth", () => {
    expect([0, 1, 4, 5, 20].map((retries) => retryDelay(retries, 0))).toEqual([
      1_000, 2_000, 16_000, 30_000, 30_000,
    ]);
    expect(retryDelay(0, 1)).toBe(1_200);
  });
});
