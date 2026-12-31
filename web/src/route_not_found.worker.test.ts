import { isNotFound } from "@tanstack/react-router";
import { describe, expect, it, vi } from "vitest";
import { Route as MapEditRoute } from "#/routes/maps/$mapId_.edit.tsx";
import { Route as MapRoute } from "#/routes/maps/$mapId.tsx";
import { Route as MatchRoute } from "#/routes/matches/$matchId.tsx";
import { Route as PlayerRoute } from "#/routes/players/$playerId.tsx";

/**
 * A detail page answers an address that names nothing with the router's not
 * found, which the server sends as a 404, rather than an error, which it sends
 * as a 500 with the validator's message on the page.
 */

type Loader = (context: unknown) => Promise<unknown>;

function loaderOf(route: { options: { loader?: unknown } }): Loader {
  return route.options.loader as Loader;
}

function queryClient(answer: () => Promise<unknown>) {
  return {
    ensureQueryData: vi.fn(answer),
    ensureInfiniteQueryData: vi.fn(async () => ({ pages: [] })),
  };
}

async function rejection(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error("expected the loader to throw");
}

describe("match page", () => {
  const load = loaderOf(MatchRoute);

  it("is not found for a malformed id, without asking the server", async () => {
    const client = queryClient(async () => {
      throw new Error("should not be asked");
    });
    const error = await rejection(
      load({
        context: { queryClient: client },
        deps: { joinSlug: null },
        params: { matchId: "zzzz" },
      }),
    );
    expect(isNotFound(error)).toBe(true);
    expect(client.ensureQueryData).not.toHaveBeenCalled();
  });

  it("is not found for a match the server does not have", async () => {
    const client = queryClient(async () => {
      throw new Error("match not found");
    });
    const error = await rejection(
      load({
        context: { queryClient: client },
        deps: { joinSlug: null },
        params: { matchId: "aaaaaaaaaaaaa" },
      }),
    );
    expect(isNotFound(error)).toBe(true);
  });

  it.each(["match service unavailable", "Map content not found", "Map revision not found"])(
    "keeps any other failure an error: %s",
    async (message) => {
      const failure = new Error(message);
      const client = queryClient(async () => {
        throw failure;
      });
      const error = await rejection(
        load({
          context: { queryClient: client },
          deps: { joinSlug: null },
          params: { matchId: "aaaaaaaaaaaaa" },
        }),
      );
      expect(error).toBe(failure);
    },
  );
});

describe.each([
  ["map page", MapRoute],
  ["map editor", MapEditRoute],
])("%s", (_name, route) => {
  const load = loaderOf(route);

  it("is not found for a malformed id, without asking the server", async () => {
    const client = queryClient(async () => null);
    const error = await rejection(
      load({ context: { queryClient: client }, params: { mapId: "999999999" } }),
    );
    expect(isNotFound(error)).toBe(true);
    expect(client.ensureQueryData).not.toHaveBeenCalled();
  });

  it("is not found for a map the catalog does not have", async () => {
    const client = queryClient(async () => null);
    const error = await rejection(
      load({ context: { queryClient: client }, params: { mapId: "aaaaaaaaaaaa" } }),
    );
    expect(isNotFound(error)).toBe(true);
  });

  it("hands the title its map's name", async () => {
    const client = queryClient(async () => ({ name: "Spann Island" }));
    await expect(
      load({ context: { queryClient: client }, params: { mapId: "aaaaaaaaaaaa" } }),
    ).resolves.toEqual({ name: "Spann Island" });
  });
});

describe("player page", () => {
  const load = loaderOf(PlayerRoute);

  it("is not found for an id longer than any player's, without asking the server", async () => {
    const client = queryClient(async () => null);
    const error = await rejection(
      load({ context: { queryClient: client }, params: { playerId: "x".repeat(80) } }),
    );
    expect(isNotFound(error)).toBe(true);
    expect(client.ensureQueryData).not.toHaveBeenCalled();
  });

  it("is not found for a player who does not exist", async () => {
    const client = queryClient(async () => null);
    const error = await rejection(
      load({ context: { queryClient: client }, params: { playerId: "nobody" } }),
    );
    expect(isNotFound(error)).toBe(true);
  });
});
