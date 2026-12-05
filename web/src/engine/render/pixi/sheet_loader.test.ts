import { afterEach, describe, expect, it, vi } from "vitest";
import { premultiplyLinear } from "../draw_list/color.ts";
import type { TextureKey } from "../draw_list/protocol.ts";
import { loadSheets, settleSheets } from "./sheet_loader.ts";

/** Two texels as a PNG decodes them, straight: an orange at half alpha, a clear one. */
const STRAIGHT = [255, 128, 0, 128, 10, 20, 30, 0];

/**
 * A browser whose sheets decode to `STRAIGHT`, read back through a WebGL2
 * context that hands back what it was given and records how.
 */
function stubBrowser(failing: string[] = []) {
  const decoded: unknown[] = [];
  const lost = vi.fn();
  const gl = new Proxy(
    {
      checkFramebufferStatus: () => "FRAMEBUFFER_COMPLETE",
      readPixels: (...args: unknown[]) => (args.at(-1) as Uint8Array).set(STRAIGHT),
      getExtension: () => ({ loseContext: lost }),
    } as Record<string | symbol, unknown>,
    {
      // Constants by their names, and every other call a no-op.
      get: (own, name) =>
        own[name] ?? (typeof name === "string" && /^[A-Z_]+$/.test(name) ? name : () => {}),
    },
  );
  vi.stubGlobal(
    "OffscreenCanvas",
    class {
      getContext = () => gl;
    },
  );
  vi.stubGlobal("fetch", async (url: string) =>
    failing.includes(url)
      ? { ok: false, status: 404, statusText: "Not Found" }
      : { ok: true, blob: async () => new Blob() },
  );
  vi.stubGlobal("createImageBitmap", async (_blob: Blob, options: unknown) => {
    decoded.push(options);
    return { width: 2, height: 1, close: () => {} };
  });
  return { decoded, lost };
}

const urls = (...keys: string[]) =>
  new Map(keys.map((key) => [key as TextureKey, `https://sheets.test/${key}.png`]));

describe("loadSheets", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("decodes a sheet straight and premultiplies it in linear light", async () => {
    const { decoded } = stubBrowser();
    const sheets = await settleSheets(loadSheets(urls("units")));
    expect(sheets.get("units" as TextureKey)).toEqual({
      width: 2,
      height: 1,
      premultiplied: premultiplyLinear(Uint8Array.from(STRAIGHT)),
    });
    expect(decoded).toEqual([{ premultiplyAlpha: "none", colorSpaceConversion: "none" }]);
  });

  it("leaves out a sheet that failed, and lets the reader's context go once all settle", async () => {
    const { lost } = stubBrowser(["https://sheets.test/missing.png"]);
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const sheets = await settleSheets(loadSheets(urls("units", "missing")));
      expect([...sheets.keys()]).toEqual(["units"]);
      expect(error).toHaveBeenCalledOnce();
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(lost).toHaveBeenCalledOnce();
    } finally {
      error.mockRestore();
    }
  });
});
