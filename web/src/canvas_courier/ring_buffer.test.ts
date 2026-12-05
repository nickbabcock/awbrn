import { describe, expect, it } from "vitest";
import {
  PressOrigin,
  SharedCanvasEventAction,
  SharedCanvasEventType,
  SharedCanvasInputReader,
  SharedCanvasInputWriter,
  SharedCanvasPointerKind,
} from "./ring_buffer";
import type { SharedCanvasDecodedEvent, SharedCanvasInputConfig } from "./ring_buffer";

function createTestConfig(capacity: number): SharedCanvasInputConfig {
  return {
    buffer: new SharedArrayBuffer(64 + capacity * 32),
    capacity,
  };
}

describe("SharedCanvasInputWriter", () => {
  it("preserves FIFO ordering across lifecycle events", () => {
    const config = createTestConfig(8);
    const writer = new SharedCanvasInputWriter(config);
    const reader = new SharedCanvasInputReader(config);
    const drained: SharedCanvasDecodedEvent[] = [];

    writer.enqueueVisibility(true, 1);
    writer.enqueueResize({ width: 320, height: 240, scaleFactor: 2 }, 2);
    writer.enqueueFocus(3);
    writer.enqueueBlur(4);

    reader.drain((event) => {
      drained.push(event);
    });

    expect(drained).toEqual([
      {
        type: SharedCanvasEventType.Visibility,
        action: SharedCanvasEventAction.Hidden,
        timestamp: 1,
      },
      {
        type: SharedCanvasEventType.Resize,
        action: SharedCanvasEventAction.Resize,
        width: 320,
        height: 240,
        scaleFactor: 2,
        timestamp: 2,
      },
      {
        type: SharedCanvasEventType.FocusChange,
        action: SharedCanvasEventAction.Focus,
        timestamp: 3,
      },
      {
        type: SharedCanvasEventType.FocusChange,
        action: SharedCanvasEventAction.Blur,
        timestamp: 4,
      },
    ]);
  });

  it("preserves pointer identity for leave events", () => {
    const config = createTestConfig(8);
    const writer = new SharedCanvasInputWriter(config);
    const reader = new SharedCanvasInputReader(config);
    const drained: SharedCanvasDecodedEvent[] = [];
    const leaveEvent = {
      button: 0,
      ctrlKey: true,
      metaKey: false,
      offsetX: 12,
      offsetY: 34,
      pointerId: 7,
      pointerType: "pen",
      shiftKey: false,
      altKey: false,
      timeStamp: 56,
    } as PointerEvent;

    writer.enqueuePointerLeave(leaveEvent);

    reader.drain((event) => {
      drained.push(event);
    });

    expect(drained).toEqual([
      {
        type: SharedCanvasEventType.Pointer,
        action: SharedCanvasEventAction.Leave,
        modifiers: 2,
        pointerKind: 2,
        pointerId: 7,
        x: 12,
        y: 34,
        button: -1,
        timestamp: 56,
      },
    ]);
  });

  it("preserves touch pointer kind and id", () => {
    const config = createTestConfig(8);
    const writer = new SharedCanvasInputWriter(config);
    const reader = new SharedCanvasInputReader(config);
    const drained: SharedCanvasDecodedEvent[] = [];
    const touchEvent = {
      button: 0,
      ctrlKey: false,
      metaKey: false,
      offsetX: 45,
      offsetY: 67,
      pointerId: 12,
      pointerType: "touch",
      shiftKey: false,
      altKey: false,
      timeStamp: 89,
    } as PointerEvent;

    writer.enqueuePointer(touchEvent, SharedCanvasEventAction.Down);

    reader.drain((event) => {
      drained.push(event);
    });

    expect(drained).toEqual([
      {
        type: SharedCanvasEventType.Pointer,
        action: SharedCanvasEventAction.Down,
        modifiers: 0,
        pointerKind: SharedCanvasPointerKind.Touch,
        pointerId: 12,
        x: 45,
        y: 67,
        button: 0,
        timestamp: 89,
      },
    ]);
  });

  it("drops the newest event when the buffer is full", () => {
    const config = createTestConfig(4);
    const writer = new SharedCanvasInputWriter(config);
    const reader = new SharedCanvasInputReader(config);
    const drained: SharedCanvasDecodedEvent[] = [];

    writer.enqueueVisibility(true, 1);
    writer.enqueueBlur(2);
    writer.enqueueVisibility(false, 3);
    writer.enqueueBlur(4);

    reader.drain((event) => {
      drained.push(event);
    });

    expect(drained).toEqual([
      {
        type: SharedCanvasEventType.Visibility,
        action: SharedCanvasEventAction.Hidden,
        timestamp: 1,
      },
      {
        type: SharedCanvasEventType.FocusChange,
        action: SharedCanvasEventAction.Blur,
        timestamp: 2,
      },
      {
        type: SharedCanvasEventType.Visibility,
        action: SharedCanvasEventAction.Visible,
        timestamp: 3,
      },
    ]);
  });

  it("distinguishes focus from blur events", () => {
    const config = createTestConfig(8);
    const writer = new SharedCanvasInputWriter(config);
    const reader = new SharedCanvasInputReader(config);
    const drained: SharedCanvasDecodedEvent[] = [];

    writer.enqueueFocus(1);
    writer.enqueueBlur(2);

    reader.drain((event) => {
      drained.push(event);
    });

    expect(drained).toEqual([
      {
        type: SharedCanvasEventType.FocusChange,
        action: SharedCanvasEventAction.Focus,
        timestamp: 1,
      },
      {
        type: SharedCanvasEventType.FocusChange,
        action: SharedCanvasEventAction.Blur,
        timestamp: 2,
      },
    ]);
  });
});

describe("SharedCanvasInputReader.waitForEvents", () => {
  it("resolves immediately when events are already queued", async () => {
    const config = createTestConfig(8);
    const writer = new SharedCanvasInputWriter(config);
    const reader = new SharedCanvasInputReader(config);

    writer.enqueueBlur(1);

    await reader.waitForEvents();

    const drained: SharedCanvasDecodedEvent[] = [];
    reader.drain((e) => drained.push(e));
    expect(drained).toHaveLength(1);
  });

  it("resolves when an event is enqueued after waiting begins", async () => {
    const config = createTestConfig(8);
    const writer = new SharedCanvasInputWriter(config);
    const reader = new SharedCanvasInputReader(config);

    const waitPromise = reader.waitForEvents();
    setTimeout(() => writer.enqueueBlur(1), 0);
    await waitPromise;

    const drained: SharedCanvasDecodedEvent[] = [];
    reader.drain((e) => drained.push(e));
    expect(drained).toHaveLength(1);
  });

  it("resolves immediately when signal is already aborted", async () => {
    const config = createTestConfig(8);
    const reader = new SharedCanvasInputReader(config);
    const controller = new AbortController();
    controller.abort();

    await reader.waitForEvents(controller.signal);
  });

  it("resolves when signal is aborted while waiting", async () => {
    const config = createTestConfig(8);
    const writer = new SharedCanvasInputWriter(config);
    const reader = new SharedCanvasInputReader(config);
    const controller = new AbortController();

    const waitPromise = reader.waitForEvents(controller.signal);
    controller.abort();
    writer.enqueueBlur(1);
    await waitPromise;
  });
});

describe("PressOrigin", () => {
  /**
   * A pointer event whose offset must not be read: in a browser, reading it
   * may lay the page out.
   */
  function pointerAt(clientX: number, clientY: number, pointerId = 1): PointerEvent {
    const event = {
      button: 0,
      ctrlKey: false,
      metaKey: false,
      clientX,
      clientY,
      pointerId,
      pointerType: "touch",
      shiftKey: false,
      altKey: false,
      timeStamp: 1,
    };
    for (const key of ["offsetX", "offsetY"]) {
      Object.defineProperty(event, key, {
        get: () => {
          throw new Error(`read ${key}`);
        },
      });
    }
    return event as unknown as PointerEvent;
  }

  /** Where each pointer event lands on the canvas, as the worker reads it. */
  function placed(reader: SharedCanvasInputReader) {
    const points: { x: number; y: number }[] = [];
    reader.drain((event) => {
      if (event.type === SharedCanvasEventType.Pointer) points.push({ x: event.x, y: event.y });
    });
    return points;
  }

  it("places a held press by its client position, measuring once", () => {
    const config = createTestConfig(16);
    const writer = new SharedCanvasInputWriter(config);
    const reader = new SharedCanvasInputReader(config);
    // A canvas laid out on a fractional pixel, as at a pixel ratio of 1.25.
    let measures = 0;
    const origin = new PressOrigin(() => {
      measures++;
      return { x: 10.4, y: 120.8 };
    });

    origin.press(1);
    writer.enqueuePointer(pointerAt(20.4, 130.8), SharedCanvasEventAction.Down, origin.current());
    for (let step = 1; step <= 3; step++) {
      writer.enqueuePointer(
        pointerAt(20.4 + step * 4, 130.8 + step * 2),
        SharedCanvasEventAction.Move,
        origin.current(),
      );
    }

    expect(measures).toBe(1);
    const points = placed(reader);
    const expected = [
      { x: 10, y: 10 },
      { x: 14, y: 12 },
      { x: 18, y: 14 },
      { x: 22, y: 16 },
    ];
    expect(points).toHaveLength(expected.length);
    for (const [index, point] of points.entries()) {
      expect(point.x).toBeCloseTo(expected[index]!.x, 4);
      expect(point.y).toBeCloseTo(expected[index]!.y, 4);
    }
  });

  it("measures again after something moves the canvas, as a scroll does", () => {
    const config = createTestConfig(16);
    const writer = new SharedCanvasInputWriter(config);
    const reader = new SharedCanvasInputReader(config);
    let top = 200;
    let measures = 0;
    const origin = new PressOrigin(() => {
      measures++;
      return { x: 0, y: top };
    });

    origin.press(1);
    writer.enqueuePointer(pointerAt(50, 250), SharedCanvasEventAction.Down, origin.current());
    // The page scrolls 80 px under the held finger.
    top = 120;
    origin.invalidate();
    expect(measures).toBe(1);
    writer.enqueuePointer(pointerAt(50, 250), SharedCanvasEventAction.Move, origin.current());
    writer.enqueuePointer(pointerAt(50, 260), SharedCanvasEventAction.Move, origin.current());

    expect(measures).toBe(2);
    expect(placed(reader)).toEqual([
      { x: 50, y: 50 },
      { x: 50, y: 130 },
      { x: 50, y: 140 },
    ]);
  });

  it("keeps the origin until the last of two fingers lets go, then reads offsets", () => {
    let measures = 0;
    const origin = new PressOrigin(() => {
      measures++;
      return { x: 5, y: 5 };
    });

    expect(origin.current()).toBeNull();
    origin.press(1);
    origin.press(2);
    origin.release(1);
    expect(origin.current()).toEqual({ x: 5, y: 5 });
    origin.release(2);
    // Nothing is held: a stale mark is dropped with the origin, and a hovering
    // mouse is placed by its own offset.
    origin.invalidate();
    expect(origin.current()).toBeNull();
    expect(measures).toBe(2);

    const config = createTestConfig(4);
    const writer = new SharedCanvasInputWriter(config);
    const reader = new SharedCanvasInputReader(config);
    const hover = { ...pointerAt(0, 0), offsetX: 7.5, offsetY: 9.25 } as unknown as PointerEvent;
    writer.enqueuePointer(hover, SharedCanvasEventAction.Move, origin.current());
    expect(placed(reader)).toEqual([{ x: 7.5, y: 9.25 }]);
  });
});
