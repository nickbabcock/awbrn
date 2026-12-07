import { afterEach, describe, expect, it, vi } from "vitest";

describe("probeRendererCapabilities", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.resetModules();
  });

  it("makes a WebGL2 context once a page, and lets it go", async () => {
    const lost = vi.fn();
    const made = vi.fn();
    vi.stubGlobal(
      "OffscreenCanvas",
      class {
        getContext() {
          made();
          return { getExtension: () => ({ loseContext: lost }) };
        }
      },
    );
    const { probeRendererCapabilities } = await import("./choose_renderer.ts");
    const first = probeRendererCapabilities();
    expect(first).toMatchObject({ webgl2: true });
    expect(probeRendererCapabilities()).toEqual(first);
    expect(made).toHaveBeenCalledOnce();
    expect(lost).toHaveBeenCalledOnce();
  });
});
