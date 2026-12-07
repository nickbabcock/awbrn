import { describe, expect, it } from "vitest";
import { PressOrigin, boardOwnsKey, isPageKey, canvasPhysicalSize } from "./dom_transport";
import {
  SharedCanvasEventAction,
  SharedCanvasEventType,
  SharedCanvasInputReader,
  SharedCanvasInputWriter,
} from "./ring_buffer";

describe("canvasPhysicalSize", () => {
  it("uses a plausible device-pixel content box", () => {
    expect(canvasPhysicalSize(390, 260, 3, { inlineSize: 1170, blockSize: 780 })).toEqual({
      width: 1170,
      height: 780,
      scaleFactor: 3,
    });
  });

  it("rejects an emulated device-pixel box reported in CSS pixels", () => {
    expect(canvasPhysicalSize(390, 260, 3, { inlineSize: 390, blockSize: 260 })).toEqual({
      width: 1170,
      height: 780,
      scaleFactor: 3,
    });
  });

  it("allows one-pixel device rounding", () => {
    expect(canvasPhysicalSize(390.4, 260.4, 2, { inlineSize: 781, blockSize: 521 })).toEqual({
      width: 781,
      height: 521,
      scaleFactor: 2,
    });
  });
});

describe("boardOwnsKey", () => {
  it("keeps the keys the board plays with away from the page", () => {
    for (const key of ["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", " ", "Backspace"]) {
      expect(boardOwnsKey({ key })).toBe(true);
    }
  });

  it("leaves Tab as the way out of the board", () => {
    expect(boardOwnsKey({ key: "Tab" })).toBe(false);
    expect(isPageKey({ key: "Tab" })).toBe(true);
    expect(isPageKey({ key: "e" })).toBe(false);
  });

  it("leaves every other key to the page", () => {
    for (const key of ["q", "e", "Enter", "Escape", "F5", "a"]) {
      expect(boardOwnsKey({ key })).toBe(false);
    }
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

  it("places a held press by its client position, measuring once until the canvas moves", () => {
    const config = { buffer: new SharedArrayBuffer(64 + 16 * 32), capacity: 16 };
    const writer = new SharedCanvasInputWriter(config);
    const reader = new SharedCanvasInputReader(config);
    // A canvas laid out on a fractional pixel, as at a pixel ratio of 1.25.
    let top = 120.8;
    let measures = 0;
    const origin = new PressOrigin(() => {
      measures++;
      return { x: 10.4, y: top };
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

    // The page scrolls 80 px under the held finger: read again, once, and
    // only when the next move needs it.
    top = 40.8;
    origin.invalidate();
    expect(measures).toBe(1);
    writer.enqueuePointer(pointerAt(32.4, 136.8), SharedCanvasEventAction.Move, origin.current());
    writer.enqueuePointer(pointerAt(32.4, 146.8), SharedCanvasEventAction.Move, origin.current());
    expect(measures).toBe(2);

    const expected = [
      { x: 10, y: 10 },
      { x: 14, y: 12 },
      { x: 18, y: 14 },
      { x: 22, y: 16 },
      { x: 22, y: 96 },
      { x: 22, y: 106 },
    ];
    const points = placed(reader);
    expect(points).toHaveLength(expected.length);
    for (const [index, point] of points.entries()) {
      expect(point.x).toBeCloseTo(expected[index]!.x, 4);
      expect(point.y).toBeCloseTo(expected[index]!.y, 4);
    }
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

    const config = { buffer: new SharedArrayBuffer(64 + 4 * 32), capacity: 4 };
    const writer = new SharedCanvasInputWriter(config);
    const reader = new SharedCanvasInputReader(config);
    const hover = { ...pointerAt(0, 0), offsetX: 7.5, offsetY: 9.25 } as unknown as PointerEvent;
    writer.enqueuePointer(hover, SharedCanvasEventAction.Move, origin.current());
    expect(placed(reader)).toEqual([{ x: 7.5, y: 9.25 }]);
  });
});
