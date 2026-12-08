import { env } from "cloudflare:workers";
import {
  __wbg_reset_state,
  canonicalizeMapDocument as canonicalizeMapDocumentWasm,
  importAwbwMapDocument,
  initLogging,
  initSync,
  MapRenderer,
  mapSlotFactions,
  mapUndefeatableFactions,
  renderSmallMapScreenshot,
} from "#/wasm/awbrn_server.js";
import type {
  AwbrnMapDocumentWire,
  AwbwMapDataWire,
  ImportedMapDocument,
} from "#/wasm/awbrn_server.js";
import serverWasmModule from "#/wasm/awbrn_server_bg.wasm";
import uiAtlasUrl from "../../assets/data/ui_atlas.json?url";
import tilesTextureUrl from "../../assets/textures/tiles.png?url";
import uiTextureUrl from "../../assets/textures/ui.png?url";
import unitsTextureUrl from "../../assets/textures/units.png?url";

initSync({ module: serverWasmModule });
startEngine();

/**
 * Set up an instance of the engine that was just made. Its panic hook is set
 * as it starts; this adds its logging, warnings and errors only, which are
 * the engine's account of something gone wrong.
 */
function startEngine(): void {
  initLogging({ level: "warn" });
}

/** How many times this isolate's engine has been started over. */
let engineGeneration = 0;

/** The traps the engine has already been started over for. */
const restartedFor = new WeakSet<object>();

/**
 * Which start of the engine this isolate is on.
 *
 * A handle the engine gave out before it was started over points into memory
 * that went with the old instance. The bindings refuse to use it, and freeing
 * it would free whatever the new instance keeps at that address, so whoever
 * holds one compares this number and lets the handle go.
 */
export function serverEngineGeneration(): number {
  return engineGeneration;
}

/**
 * Start the engine over if `error` is a trap, and say whether it was.
 *
 * A panic, a failed allocation or an overflowed stack aborts the engine in
 * the middle of what it was doing. Nothing unwinds: the call's stack and any
 * borrow or lock it held stay as the trap left them, in the one instance every
 * match and request in this isolate shares. Rather than go on in it, the
 * engine is made again from the same module, and everything held in the old
 * one is read again from where it is kept.
 */
export function restartServerEngineAfterTrap(error: unknown): boolean {
  if (!isTrap(error)) {
    return false;
  }
  // A trap is caught where it happened and often again further out. The
  // engine it came from is started over once.
  if (restartedFor.has(error)) {
    return true;
  }
  restartedFor.add(error);
  console.error("The engine trapped, so it is started over:", error);
  __wbg_reset_state();
  engineGeneration += 1;
  // The atlases are decoded again by the next map drawn.
  renderer = null;
  startEngine();
  return true;
}

/**
 * Whether an error is the engine aborting. Most traps are a `RuntimeError`.
 * Recursion that runs out of the host's stack is a `RangeError` instead, and
 * leaves the engine's own stack where it stopped just the same.
 */
function isTrap(error: unknown): error is Error {
  return (
    error instanceof WebAssembly.RuntimeError ||
    (error instanceof RangeError && /call stack/i.test(error.message))
  );
}

/** Run one call into the engine, starting the engine over if it traps. */
function callEngine<T>(call: () => T): T {
  try {
    return call();
  } catch (error) {
    restartServerEngineAfterTrap(error);
    throw error;
  }
}

export function canonicalizeAwbwMap(source: AwbwMapDataWire): ImportedMapDocument {
  return callEngine(() => importAwbwMapDocument(source));
}

/**
 * Check a map written in the editor, and hash it the way an import is hashed.
 *
 * The browser is not trusted with either half. The board is put back through
 * the same validation an imported map goes through, and the three digests come
 * from the same code, so a map drawn here and a map imported from AWBW are
 * stored and matched by the same rules.
 */
export function canonicalizeMapDocument(document: AwbrnMapDocumentWire): ImportedMapDocument {
  return callEngine(() => canonicalizeMapDocumentWasm(document));
}

/**
 * The faction each of a map's seats starts with, as faction codes.
 *
 * The map decides this, not the seat: a seat's faction is which of the map's
 * properties it owns. The rule lives in the map crate, so a seat is given the
 * same faction here as the engine gives it when the match opens. How many
 * seats there are is the map's own player count, so the answer is as long as
 * the match that map opens.
 */
export function mapSlotFactionCodes(document: AwbrnMapDocumentWire): string[] {
  return callEngine(() => mapSlotFactions(document));
}

/** The factions on a map that hold no HQ, no Lab and no unit, as faction codes. */
export function mapUndefeatableFactionCodes(document: AwbrnMapDocumentWire): string[] {
  return callEngine(() => mapUndefeatableFactions(document));
}

/**
 * Draw a map at its starting position, at sprite size.
 *
 * The renderer that holds the decoded atlases is built the first time a map is
 * drawn and then kept, so an isolate reads and decodes them once however many
 * maps it goes on to draw.
 */
export async function renderFullMapScreenshotPng(
  document: AwbrnMapDocumentWire,
): Promise<Uint8Array> {
  const generation = engineGeneration;
  let drawer = await mapRenderer();
  if (engineGeneration !== generation) {
    // The engine was started over while the atlases loaded, so the renderer
    // may be from the old one. The restart dropped it; this builds another.
    drawer = await mapRenderer();
  }
  return callEngine(() => drawer.renderFull(document));
}

/**
 * Draw a map as a smallmap: four pixels for each tile, terrain only.
 *
 * It draws from a fixed palette, so it reads no atlas and needs nothing
 * loaded first.
 */
export function renderSmallMapScreenshotPng(document: AwbrnMapDocumentWire): Uint8Array {
  return callEngine(() => renderSmallMapScreenshot(document));
}

let renderer: Promise<MapRenderer> | null = null;

function mapRenderer(): Promise<MapRenderer> {
  // A failed load is not remembered: the next map to be drawn tries again.
  renderer ??= buildRenderer().catch((error: unknown) => {
    renderer = null;
    throw error;
  });
  return renderer;
}

async function buildRenderer(): Promise<MapRenderer> {
  const [tiles, units, ui, uiAtlas] = await Promise.all([
    readAsset(tilesTextureUrl),
    readAsset(unitsTextureUrl),
    readAsset(uiTextureUrl),
    readAsset(uiAtlasUrl),
  ]);
  return callEngine(() => new MapRenderer(tiles, units, ui, uiAtlas));
}

async function readAsset(url: string): Promise<Uint8Array> {
  // The binding wants an absolute URL and reads only the path from it. The
  // host has to be one the development server accepts, because there this
  // binding is that server, and it refuses a host it does not serve.
  const response = await env.ASSETS.fetch(new URL(url, "http://localhost"));
  if (!response.ok) {
    throw new Error(`the renderer could not read ${url} (${response.status})`);
  }

  return new Uint8Array(await response.arrayBuffer());
}
