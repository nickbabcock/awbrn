// Print what the optimized Wasm builds of the page weigh, and fail when one
// is over its limit.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { brotliCompressSync, gzipSync } from "node:zlib";

const src = join(import.meta.dirname, "..", "web", "src");

const limits = {
  // Every player downloads this one. The limit is about a tenth over its size,
  // so raise it only for a feature that is worth the download.
  "wasm/awbrn_wasm_bg.wasm": 14_000_000,
  // Cloudflare serves no file over 25 MiB.
  "wasm_bevy/awbrn_wasm_bg.wasm": 25 * 1024 * 1024,
};

for (const [file, limit] of Object.entries(limits)) {
  const wasm = readFileSync(join(src, file));
  const gzip = gzipSync(wasm, { level: 9 }).length;
  const brotli = brotliCompressSync(wasm).length;
  const count = (bytes: number) => bytes.toLocaleString("en-US");
  console.log(
    `${file}: ${count(wasm.length)} bytes of ${count(limit)}, ` +
      `gzip ${count(gzip)}, brotli ${count(brotli)}`,
  );
  if (wasm.length > limit) {
    console.error(`error: ${file} is over its limit by ${count(wasm.length - limit)} bytes`);
    process.exitCode = 1;
  }
}
