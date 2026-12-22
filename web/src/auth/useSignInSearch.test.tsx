import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import { renderToString } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { useSignInSearch } from "./useSignInSearch.ts";

/** What the hook gives a page at `address`. */
async function searchAt(address: string) {
  let search: ReturnType<typeof useSignInSearch> | undefined;
  function Page() {
    search = useSignInSearch();
    return null;
  }
  const router = createRouter({
    history: createMemoryHistory({ initialEntries: [address] }),
    routeTree: createRootRoute({ component: Page, notFoundComponent: () => null }),
  });
  await router.load();
  renderToString(<RouterProvider router={router} />);
  return search;
}

describe("the search a sign-in key carries", () => {
  it("comes back to the page it is on, invite and all", async () => {
    expect(await searchAt("/?join=abc123")).toEqual({
      redirect: "/?join=abc123",
    });
  });

  it("leaves home out, where signing in goes anyway", async () => {
    expect(await searchAt("/")).toEqual({ redirect: undefined });
  });
});
