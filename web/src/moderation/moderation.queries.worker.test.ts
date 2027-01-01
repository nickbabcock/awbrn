import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { describe, expect, it } from "vitest";
import {
  moderationMatchQueryOptions,
  moderationPlayerQueryOptions,
  moderationRecordQueryOptions,
} from "./moderation.queries.ts";

/** How many times a console read is tried before it settles on `failure`. */
async function triesUntilFailed(
  options: ReturnType<typeof moderationPlayerQueryOptions>,
  failure: () => unknown,
): Promise<number> {
  const client = new QueryClient();
  let tries = 0;
  const observer = new QueryObserver(client, {
    ...options,
    retryDelay: 0,
    queryFn: () => {
      tries += 1;
      throw failure();
    },
  } as unknown as typeof options);
  await new Promise<void>((resolve) => {
    const stop = observer.subscribe((result) => {
      if (result.status !== "error") return;
      stop();
      resolve();
    });
  });
  client.clear();
  return tries;
}

describe("a console read that fails", () => {
  it("settles on the first answer when the id matches nobody", async () => {
    const notFound = () => new Response("User not found", { status: 404 });
    expect(await triesUntilFailed(moderationPlayerQueryOptions("nobody"), notFound)).toBe(1);
    expect(
      await triesUntilFailed(
        moderationMatchQueryOptions("nobody") as unknown as ReturnType<
          typeof moderationPlayerQueryOptions
        >,
        notFound,
      ),
    ).toBe(1);
  });

  it("is tried again when the connection or the server failed", async () => {
    const dropped = () => new TypeError("Failed to fetch");
    const serverFailed = () => new Response("", { status: 500 });
    expect(await triesUntilFailed(moderationPlayerQueryOptions("someone"), dropped)).toBe(4);
    expect(
      await triesUntilFailed(
        moderationRecordQueryOptions("someone") as unknown as ReturnType<
          typeof moderationPlayerQueryOptions
        >,
        serverFailed,
      ),
    ).toBe(4);
  });
});
