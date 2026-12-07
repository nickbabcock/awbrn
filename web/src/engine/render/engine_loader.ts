/**
 * Loads the engine's wasm build the renderer needs, once per worker.
 *
 * Pixi draws from the build without Bevy's renderer, in #/wasm. Bevy draws
 * with the build that has its renderer, in #/wasm_bevy, which is reached
 * through a glob: a checkout that built only the first still serves, type
 * checks and bundles, and asking it for Bevy falls back to Pixi.
 */
import init, * as pixiGlue from "#/wasm/awbrn_wasm.js";
import pixiWasmUrl from "#/wasm/awbrn_wasm_bg.wasm?url";

/** Which wasm build to load: without Bevy's renderer, or with it. */
export type EngineBuild = "pixi" | "bevy";

/** Both builds export the same API, so one set of declarations serves. */
export type EngineGlue = typeof pixiGlue;

export interface Engine {
  build: EngineBuild;
  glue: EngineGlue;
  /** The build's memory, where a draw list drain leaves its nodes. */
  memory: WebAssembly.Memory;
}

const bevyGlue = import.meta.glob<EngineGlue>("../../wasm_bevy/awbrn_wasm.js");
const bevyWasmUrl = import.meta.glob<string>("../../wasm_bevy/awbrn_wasm_bg.wasm", {
  query: "?url",
  import: "default",
});

let selected: { build: EngineBuild; engine: Promise<Engine> } | undefined;

async function load(build: EngineBuild): Promise<Engine> {
  if (build === "bevy") {
    const [glue, url] = [Object.values(bevyGlue)[0], Object.values(bevyWasmUrl)[0]];
    if (glue && url) {
      const [module, path] = await Promise.all([glue(), url()]);
      const output = await module.default({ module_or_path: path });
      return { build, glue: module, memory: output.memory };
    }
    console.warn("This build has no Bevy renderer (web/src/wasm_bevy): Pixi draws instead");
  }
  const output = await init({ module_or_path: pixiWasmUrl });
  return { build: "pixi", glue: pixiGlue, memory: output.memory };
}

/**
 * Picks the build this worker loads, and starts loading it. Only the first
 * choice counts: a worker holds one engine.
 */
export function selectBuild(build: EngineBuild): Promise<Engine> {
  if (!selected) {
    selected = { build, engine: load(build) };
  } else if (selected.build !== build) {
    console.warn(`The ${selected.build} build is already loaded; ignoring ${build}`);
  }
  return selected.engine;
}

/** The engine this worker loaded, or the Pixi build when none was picked. */
export function engine(): Promise<Engine> {
  return selected?.engine ?? selectBuild("pixi");
}
