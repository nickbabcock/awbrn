import { afterEach, describe, expect, it, vi } from "vitest";
import { lazyCompanion } from "./lazy_companion.ts";
import type { CompareView } from "./lazy_companion.ts";

class FakeElement {
  style: Record<string, string> = {};
  children: FakeElement[] = [];
  focus = vi.fn();
  constructor(readonly name: string) {}
  appendChild(child: FakeElement) {
    this.children.push(child);
  }
  replaceChildren(...children: FakeElement[]) {
    this.children = children;
  }
}

function setup(activeElement?: FakeElement) {
  vi.stubGlobal("document", {
    createElement: (name: string) => new FakeElement(name),
    activeElement,
  });
  const primary = new FakeElement("pixi");
  const companion = new FakeElement("bevy");
  const viewFrame = new FakeElement("view");
  const dispose = vi.fn();
  const frame = vi.fn(() => viewFrame);
  const makeView = vi.fn(() => ({ frame, dispose })) as unknown as CompareView;
  let resolve!: (view: CompareView) => void;
  const load = new Promise<CompareView>((r) => (resolve = r));
  const layout = lazyCompanion(load, async () => null);
  const slot = layout.frame(
    primary as unknown as HTMLCanvasElement,
    companion as unknown as HTMLCanvasElement,
  ) as unknown as FakeElement;
  return {
    primary,
    companion,
    viewFrame,
    frame,
    dispose,
    layout,
    slot,
    load: () => resolve(makeView),
  };
}

describe("lazyCompanion", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("holds both canvases at once, then hands them to the view once it loads", async () => {
    const { primary, companion, viewFrame, frame, slot, load } = setup();
    expect(slot.style.display).toBe("contents");
    expect(slot.children).toEqual([companion, primary]);

    load();
    await Promise.resolve();
    await Promise.resolve();
    expect(frame).toHaveBeenCalledWith(primary, companion);
    expect(slot.children).toEqual([viewFrame]);
    expect(primary.focus).not.toHaveBeenCalled();
  });

  it("keeps the game canvas focused through the move", async () => {
    const active = new FakeElement("pixi");
    const harness = setup(active);
    // The canvas the layout was given is the focused one.
    Object.assign(harness.primary, { focus: active.focus });
    vi.stubGlobal("document", { activeElement: harness.primary });
    harness.load();
    await Promise.resolve();
    await Promise.resolve();
    expect(active.focus).toHaveBeenCalledOnce();
  });

  it("disposes the view it made, and makes none once disposed", async () => {
    const first = setup();
    first.load();
    await Promise.resolve();
    await Promise.resolve();
    first.layout.dispose?.();
    expect(first.dispose).toHaveBeenCalledOnce();

    const second = setup();
    second.layout.dispose?.();
    second.load();
    await Promise.resolve();
    await Promise.resolve();
    expect(second.frame).not.toHaveBeenCalled();
    expect(second.slot.children).toEqual([second.companion, second.primary]);
  });
});
