import { runInDurableObject } from "cloudflare:test";
import { beforeAll } from "vitest";

/**
 * Starts one of the namespace's Durable Objects before the file's tests.
 *
 * The first Durable Object a test file starts is slow, up to seconds while
 * every core runs a test file, where each one after it starts in
 * milliseconds. Importing the worker's entry module beforehand does not make
 * it any faster, so an object is started. Doing that in a hook pays for it
 * once, under the hook's budget, rather than in whichever test starts one
 * first, whose 5 s budget it would otherwise eat into.
 *
 * It also loads the app's Wasm, which `match_host_fixture.ts` needs.
 */
export function startDurableObjectBeforeTests(
  namespace: DurableObjectNamespace<Rpc.DurableObjectBranded>,
): void {
  beforeAll(async () => {
    await runInDurableObject(namespace.get(namespace.idFromName("before-tests")), () => {});
  });
}
