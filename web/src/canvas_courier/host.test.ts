import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BOARD_HINT, BOARD_LABEL, CanvasCourierHost } from "./host";
import type { CanvasCourierTransport } from "./dom_transport";
import {
  SharedCanvasEventAction,
  SharedCanvasEventType,
  SharedCanvasInputReader,
  type SharedCanvasDecodedEvent,
} from "./ring_buffer";

class TestContainer {
  child: TestCanvas | null = null;

  appendChild(canvas: TestCanvas) {
    canvas.remove();
    this.child = canvas;
    canvas.parentElement = this;
  }
}

class TestCanvas extends EventTarget {
  className = "";
  tabIndex = -1;
  attributes = new Map<string, string>();
  width = 300;
  height = 150;
  style = { cursor: "", touchAction: "" };
  parentElement: TestContainer | null = null;
  transferControlToOffscreen = vi.fn(() => ({ width: 300, height: 150 }));
  setPointerCapture = vi.fn();
  /** Where the canvas's border box stands in the viewport. */
  left = 0;
  top = 0;
  clientLeft = 0;
  clientTop = 0;

  getBoundingClientRect() {
    return { left: this.left, top: this.top, width: 480, height: 320 };
  }

  setAttribute(name: string, value: string) {
    this.attributes.set(name, value);
  }

  focus() {
    testDocument.activeElement = this;
    this.dispatchEvent(new Event("focus"));
  }

  remove() {
    if (this.parentElement) this.parentElement.child = null;
    this.parentElement = null;
    if (testDocument.activeElement === this) {
      testDocument.activeElement = null;
      this.dispatchEvent(new Event("blur"));
    }
  }

  replaceWith(canvas: TestCanvas) {
    const parent = this.parentElement;
    this.remove();
    parent?.appendChild(canvas);
  }
}

class TestDocument extends EventTarget {
  activeElement: TestCanvas | null = null;
  hidden = false;
  createElement = vi.fn(() => new TestCanvas());
}

class TestResizeObserver {
  static latest: TestResizeObserver;
  observe = vi.fn();
  disconnect = vi.fn();

  constructor(private readonly callback: (entries: ResizeObserverEntry[]) => void) {
    TestResizeObserver.latest = this;
  }

  resize(width: number, height: number) {
    this.callback([{ contentRect: { width, height } } as ResizeObserverEntry]);
  }
}

let testDocument: TestDocument;
/** Every media query the page watches, until its change is fired. */
let mediaQueries: EventTarget[];

/** Fires a change on each of `queries`, as a new pixel ratio does. */
function changeEach(queries: EventTarget[]) {
  for (const query of queries) query.dispatchEvent(new Event("change"));
}

function containerElement(container: TestContainer): HTMLElement {
  return container as unknown as HTMLElement;
}

function drain(reader: SharedCanvasInputReader): SharedCanvasDecodedEvent[] {
  const events: SharedCanvasDecodedEvent[] = [];
  reader.drain((event) => events.push(event));
  return events;
}

beforeEach(() => {
  testDocument = new TestDocument();
  mediaQueries = [];
  vi.stubGlobal("crossOriginIsolated", true);
  vi.stubGlobal("document", testDocument);
  vi.stubGlobal(
    "window",
    Object.assign(new EventTarget(), {
      devicePixelRatio: 2,
      matchMedia: () => {
        const query = new EventTarget();
        mediaQueries.push(query);
        return query;
      },
    }),
  );
  vi.stubGlobal("ResizeObserver", TestResizeObserver);
});

afterEach(() => vi.unstubAllGlobals());

describe("CanvasCourierHost", () => {
  it("constructs without browser globals", () => {
    vi.stubGlobal("document", undefined);
    vi.stubGlobal("window", undefined);
    const host = new CanvasCourierHost("board", vi.fn());
    expect(host.canvas).toBeNull();
    host.dispose();
  });

  it("names the board for a screen reader and points it at the keys", () => {
    const host = new CanvasCourierHost("board", vi.fn());
    const container = new TestContainer();
    host.attach(containerElement(container));
    const canvas = container.child!;
    expect(canvas.attributes.get("role")).toBe("application");
    expect(canvas.attributes.get("aria-label")).toBe(BOARD_LABEL);
    expect(canvas.attributes.get("aria-description")).toBe(BOARD_HINT);
    host.dispose();
  });

  it("says what the board is doing after its name", () => {
    const host = new CanvasCourierHost("board", vi.fn());
    const first = new TestContainer();
    host.attach(containerElement(first));
    host.setDescription("Reviewing. Press ? for its keys.");
    expect(first.child!.attributes.get("aria-description")).toBe(
      "Reviewing. Press ? for its keys.",
    );
    host.dispose();
  });

  it("keeps one transfer across effect cleanup and a move to another container", () => {
    const onSurface = vi.fn();
    const host = new CanvasCourierHost("board", onSurface);
    const first = new TestContainer();
    const second = new TestContainer();
    host.attach(containerElement(first));
    const canvas = first.child!;
    const config = onSurface.mock.calls[0]![1].inputConfig;

    host.detach(containerElement(first));
    host.attach(containerElement(first));
    host.attach(containerElement(second));
    host.detach(containerElement(first));

    expect(first.child).toBeNull();
    expect(second.child).toBe(canvas);
    expect(canvas.transferControlToOffscreen).toHaveBeenCalledOnce();
    expect(onSurface).toHaveBeenCalledOnce();
    expect(onSurface.mock.calls[0]![1].inputConfig).toBe(config);
    host.dispose();
    expect(second.child).toBeNull();
  });

  it("clears input and pauses on detach, then resumes with the same queue and size", () => {
    let transport!: CanvasCourierTransport;
    const host = new CanvasCourierHost("board", (_, next) => {
      transport = next;
    });
    const container = new TestContainer();
    host.attach(containerElement(container));
    const canvas = container.child!;
    const observer = TestResizeObserver.latest;
    const reader = new SharedCanvasInputReader(transport.inputConfig);
    canvas.focus();
    drain(reader);

    host.detach(containerElement(container));
    expect(drain(reader).map((event) => [event.type, event.action])).toEqual([
      [SharedCanvasEventType.FocusChange, SharedCanvasEventAction.Blur],
      [SharedCanvasEventType.Visibility, SharedCanvasEventAction.Hidden],
    ]);
    expect(observer.disconnect).toHaveBeenCalledOnce();
    expect(transport.currentSize()).toEqual({ width: 960, height: 640, scaleFactor: 2 });
    canvas.dispatchEvent(new Event("focus"));
    testDocument.dispatchEvent(new Event("visibilitychange"));
    host.detach(containerElement(container));
    expect(drain(reader)).toEqual([]);

    host.attach(containerElement(container));
    const events = drain(reader);
    expect(events.map((event) => event.type)).toEqual([
      SharedCanvasEventType.Resize,
      SharedCanvasEventType.FocusChange,
      SharedCanvasEventType.Visibility,
    ]);
    expect(events[2]!.action).toBe(SharedCanvasEventAction.Visible);
    host.dispose();
  });

  it("keeps the last size when the observer reports an empty canvas", () => {
    let transport!: CanvasCourierTransport;
    const host = new CanvasCourierHost("board", (_, next) => {
      transport = next;
    });
    host.attach(containerElement(new TestContainer()));
    const reader = new SharedCanvasInputReader(transport.inputConfig);
    drain(reader);
    TestResizeObserver.latest.resize(0, 0);
    TestResizeObserver.latest.resize(480, 0);
    expect(drain(reader)).toEqual([]);
    expect(transport.currentSize()).toEqual({ width: 960, height: 640, scaleFactor: 2 });

    TestResizeObserver.latest.resize(640, 480);
    expect(drain(reader)).toMatchObject([
      { type: SharedCanvasEventType.Resize, width: 1280, height: 960 },
    ]);
    host.dispose();
  });

  it("updates styles without another transfer and renews with focus and a new queue", () => {
    const onSurface = vi.fn();
    const host = new CanvasCourierHost("board", onSurface);
    const container = new TestContainer();
    host.setCursor("crosshair");
    host.attach(containerElement(container));
    const previous = container.child!;
    const previousConfig = onSurface.mock.calls[0]![1].inputConfig;
    previous.focus();
    host.setClassName("board hidden");
    expect(previous.className).toBe("board hidden");
    expect(previous.transferControlToOffscreen).toHaveBeenCalledOnce();

    host.renew();
    expect(container.child).not.toBe(previous);
    expect(container.child!.className).toBe("board hidden");
    expect(container.child!.style.cursor).toBe("crosshair");
    expect(testDocument.activeElement).toBe(container.child);
    expect(onSurface).toHaveBeenCalledTimes(2);
    const transport = onSurface.mock.calls[1]![1] as CanvasCourierTransport;
    expect(transport.inputConfig).not.toBe(previousConfig);
    expect(drain(new SharedCanvasInputReader(transport.inputConfig))).toMatchObject([
      { type: SharedCanvasEventType.Resize },
      { type: SharedCanvasEventType.FocusChange, action: SharedCanvasEventAction.Focus },
      { type: SharedCanvasEventType.Visibility, action: SharedCanvasEventAction.Visible },
    ]);
    host.dispose();
  });

  it("lays a companion canvas out beside the first, sized and transferred with it", () => {
    const onSurface = vi.fn();
    const frames: TestFrame[] = [];
    const dispose = vi.fn();
    const host = new CanvasCourierHost("board", onSurface, {
      companion: () => ({
        frame(primary, companion) {
          const frame = new TestFrame(
            primary as unknown as TestCanvas,
            companion as unknown as TestCanvas,
          );
          frames.push(frame);
          return frame as unknown as HTMLElement;
        },
        dispose,
      }),
    });
    const container = new TestContainer();
    host.attach(containerElement(container));
    const [frame] = frames;
    expect(container.child).toBe(frame);
    const surface = onSurface.mock.calls[0]![0];
    expect(surface.canvas).toBe(frame!.primary);
    expect(host.canvas).toBe(frame!.primary);
    expect(surface.companion.canvas).toBe(frame!.companion);
    expect(frame!.companion.transferControlToOffscreen).toHaveBeenCalledOnce();
    expect(frame!.companion.tabIndex).toBe(-1);
    host.setClassName("board wide");
    expect(frame!.companion.className).toBe("board wide");

    host.detach(containerElement(container));
    expect(container.child).toBeNull();
    host.attach(containerElement(container));
    expect(container.child).toBe(frame);

    host.renew();
    expect(dispose).toHaveBeenCalledOnce();
    expect(container.child).toBe(frames[1]);
    host.dispose();
    expect(dispose).toHaveBeenCalledTimes(2);
    expect(container.child).toBeNull();
  });
});

describe("CanvasCourierTransport pointer placement", () => {
  /**
   * A pointer event at a client position. While `offsetOf` is null its offset
   * throws, as a read that could lay the page out; otherwise it is the offset
   * the browser would give against that canvas position.
   */
  function pointer(
    type: string,
    clientX: number,
    clientY: number,
    offsetOf: { x: number; y: number } | null,
  ): Event {
    const event = new Event(type);
    const offset = (key: string, value: number) => () => {
      if (offsetOf === null) throw new Error(`read ${key}`);
      return value;
    };
    Object.defineProperties(event, {
      button: { value: 0 },
      clientX: { value: clientX },
      clientY: { value: clientY },
      pointerId: { value: 1 },
      pointerType: { value: "touch" },
      getCoalescedEvents: { value: () => [] },
      offsetX: { get: offset("offsetX", clientX - (offsetOf?.x ?? 0)) },
      offsetY: { get: offset("offsetY", clientY - (offsetOf?.y ?? 0)) },
    });
    return event;
  }

  function placements(reader: SharedCanvasInputReader) {
    return drain(reader)
      .filter((event) => event.type === SharedCanvasEventType.Pointer)
      .map((event) => [event.action, event.x, event.y]);
  }

  function attached() {
    let transport!: CanvasCourierTransport;
    const host = new CanvasCourierHost("board", (_, next) => {
      transport = next;
    });
    const container = new TestContainer();
    host.attach(containerElement(container));
    const canvas = container.child!;
    const reader = new SharedCanvasInputReader(transport.inputConfig);
    drain(reader);
    canvas.left = 10.5;
    canvas.top = 120.25;
    canvas.clientLeft = 1;
    canvas.clientTop = 1;
    const measure = vi.spyOn(canvas, "getBoundingClientRect");
    return { host, canvas, reader, measure };
  }

  it("places a held press by its client position, measured on press and after a scroll", () => {
    const { host, canvas, reader, measure } = attached();
    canvas.dispatchEvent(pointer("pointerdown", 111.5, 221.25, null));
    canvas.dispatchEvent(pointer("pointermove", 131.5, 241.25, null));
    expect(measure).toHaveBeenCalledOnce();

    // The page scrolls the canvas up under the held finger.
    canvas.top = 40.25;
    testDocument.dispatchEvent(new Event("scroll"));
    canvas.dispatchEvent(pointer("pointermove", 131.5, 241.25, null));
    expect(measure).toHaveBeenCalledTimes(2);
    expect(placements(reader)).toEqual([
      [SharedCanvasEventAction.Down, 100, 100],
      [SharedCanvasEventAction.Move, 120, 120],
      [SharedCanvasEventAction.Move, 120, 200],
    ]);
    host.dispose();
  });

  it.each([
    ["the window resizes", () => window.dispatchEvent(new Event("resize"))],
    [
      "full screen opens or closes",
      () => testDocument.dispatchEvent(new Event("fullscreenchange")),
    ],
    ["the pixel ratio changes", () => changeEach(mediaQueries.splice(0))],
    ["the canvas changes size", () => TestResizeObserver.latest.resize(480, 320)],
  ])("measures a held press again each time %s", (_, moveCanvas) => {
    const { host, canvas, reader } = attached();
    canvas.dispatchEvent(pointer("pointerdown", 111.5, 221.25, null));
    // Twice, so a listener that fires once must have listened again.
    for (const top of [80.25, 40.25]) {
      canvas.top = top;
      moveCanvas();
      canvas.dispatchEvent(pointer("pointermove", 111.5, 221.25, null));
    }
    expect(placements(reader)).toEqual([
      [SharedCanvasEventAction.Down, 100, 100],
      [SharedCanvasEventAction.Move, 100, 140],
      [SharedCanvasEventAction.Move, 100, 180],
    ]);
    host.dispose();
  });

  it("measures again for a cancelled press, then lets go of it", () => {
    const { host, canvas, reader } = attached();
    canvas.dispatchEvent(pointer("pointerdown", 111.5, 221.25, null));
    // Layout moved the canvas in this frame, and nothing has said so yet.
    canvas.left = 50.5;
    canvas.dispatchEvent(pointer("pointercancel", 111.5, 221.25, null));
    canvas.dispatchEvent(pointer("pointermove", 21.5, 131.25, { x: 0, y: 0 }));
    expect(placements(reader)).toEqual([
      [SharedCanvasEventAction.Down, 100, 100],
      [SharedCanvasEventAction.Leave, 60, 100],
      [SharedCanvasEventAction.Move, 21.5, 131.25],
    ]);
    host.dispose();
  });

  it("measures again for a release and leaves hover to the offset", () => {
    const { host, canvas, reader } = attached();
    canvas.dispatchEvent(pointer("pointerdown", 111.5, 221.25, null));
    // Layout moved the canvas in this frame, and nothing has said so yet.
    canvas.left = 50.5;
    canvas.dispatchEvent(pointer("pointerup", 111.5, 221.25, null));
    canvas.dispatchEvent(pointer("pointermove", 81.5, 201.25, { x: 51.5, y: 121.25 }));
    expect(placements(reader)).toEqual([
      [SharedCanvasEventAction.Down, 100, 100],
      [SharedCanvasEventAction.Up, 60, 100],
      [SharedCanvasEventAction.Move, 30, 80],
    ]);
    host.dispose();
  });

  it("measures a held press again once the page says the canvas moved", () => {
    const { host, canvas, reader, measure } = attached();
    canvas.dispatchEvent(pointer("pointerdown", 111.5, 221.25, null));
    // Full screen built out of CSS ends: the canvas moves and keeps its size.
    canvas.left = 50.5;
    host.canvasMoved();
    canvas.dispatchEvent(pointer("pointermove", 111.5, 221.25, null));
    expect(measure).toHaveBeenCalledTimes(2);
    expect(placements(reader)).toEqual([
      [SharedCanvasEventAction.Down, 100, 100],
      [SharedCanvasEventAction.Move, 60, 100],
    ]);
    host.dispose();
  });

  it("lets go of a press whose capture was lost", () => {
    const { host, canvas, reader } = attached();
    canvas.dispatchEvent(pointer("pointerdown", 111.5, 221.25, null));
    const lost = new Event("lostpointercapture");
    Object.defineProperty(lost, "pointerId", { value: 1 });
    canvas.dispatchEvent(lost);
    canvas.dispatchEvent(pointer("pointermove", 21.5, 131.25, { x: 0, y: 0 }));
    expect(placements(reader)).toEqual([
      [SharedCanvasEventAction.Down, 100, 100],
      [SharedCanvasEventAction.Move, 21.5, 131.25],
    ]);
    host.dispose();
  });
});

/** What a companion layout puts in the container: both canvases. */
class TestFrame extends TestCanvas {
  constructor(
    readonly primary: TestCanvas,
    readonly companion: TestCanvas,
  ) {
    super();
  }
}
