import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import { renderToString } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Countdown } from "#/matchmaking/components/Countdown.tsx";
import { textOf } from "../../test/markup.ts";

afterEach(() => vi.useRealTimers());

describe("a countdown in the first render", () => {
  it("counts from the time the server drew the page, however late it renders", async () => {
    vi.useFakeTimers({ now: Date.UTC(2026, 7, 3), toFake: ["Date"] });
    const deadlineAt = new Date(Date.now() + 27 * 60_000 + 44_000).toISOString();
    const router = createRouter({
      history: createMemoryHistory({ initialEntries: ["/"] }),
      routeTree: createRootRoute({
        component: () => <Countdown deadlineAt={deadlineAt} />,
        loader: () => ({ renderedAt: Date.now() }),
      }),
    });
    await router.load();

    // The browser takes the page over three seconds after it was drawn.
    vi.setSystemTime(Date.now() + 3_000);
    expect(textOf(renderToString(<RouterProvider router={router} />))).toContain("27m 44s");
  });
});
