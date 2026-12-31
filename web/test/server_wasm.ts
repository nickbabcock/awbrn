import { readFileSync } from "node:fs";
import { initSync } from "#/wasm/awbrn_server.js";

/** Starts the server's Wasm for a test that runs in Node, where it is a file to read. */
initSync({
  module: readFileSync(new URL("../src/wasm/awbrn_server_bg.wasm", import.meta.url)),
});
