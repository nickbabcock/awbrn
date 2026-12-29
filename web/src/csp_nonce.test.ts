import { beforeAll, describe, expect, it, vi } from "vitest";

// The app's routes are swapped for a bare document, since the worker tests do
// not compile StyleX, and development's seeding is skipped.
vi.mock("./routeTree.gen", async () => {
  const { HeadContent, Scripts, createRootRoute, createRoute } =
    await import("@tanstack/react-router");
  const { createElement: h } = await import("react");
  const root = createRootRoute({
    head: () => ({ scripts: [{ children: "globalThis.inHead = true;" }] }),
    shellComponent: ({ children }) =>
      h(
        "html",
        { lang: "en" },
        h("head", null, h(HeadContent)),
        h("body", null, children, h(Scripts)),
      ),
  });
  const page = createRoute({
    getParentRoute: () => root,
    path: "/",
    component: () => h("p", null, "page"),
  });
  return { routeTree: root.addChildren([page]) };
});
vi.mock("#/components/DefaultCatchBoundary.tsx", () => ({ DefaultCatchBoundary: () => null }));
vi.mock("#/components/NotFound.tsx", () => ({ NotFound: () => null }));
vi.mock("#/auth/dev_seed.server.ts", () => ({ seedDevAccounts: async () => [] }));
vi.mock("#/maps/dev_seed.server.ts", () => ({
  attributeDevMaps: async () => {},
  seedDevMaps: async () => {},
}));
vi.mock("#/matchmaking/dev_seed.server.ts", () => ({ seedDevRankedSeeks: async () => {} }));

const { default: worker } = await import("#/server.ts");
const { getRouter } = await import("#/router.tsx");

async function fetchPage() {
  const response = await worker.fetch(
    new Request("https://awbrn.example/", { headers: { Accept: "text/html" } }),
  );
  const html = await response.text();
  const policy = response.headers.get("Content-Security-Policy") ?? "";
  const nonce = /'nonce-([^']+)'/.exec(policy)?.[1];
  const scripts = [...html.matchAll(/<script\b[^>]*>/g)].map(([tag]) => tag);
  return { response, html, nonce, scripts };
}

// The first page takes seconds on a busy machine. A hook has a longer timeout.
beforeAll(async () => {
  await fetchPage();
});

describe("a page's nonce", () => {
  it("is on every script of the page, named by its policy, and new each time", async () => {
    const { response, html, nonce, scripts } = await fetchPage();

    expect(response.status).toBe(200);
    expect(nonce).toMatch(/^[A-Za-z0-9+/]{22}==$/);
    // The head's script, the router's hydration data and the entry module.
    expect(scripts.length).toBeGreaterThanOrEqual(3);
    for (const tag of scripts) {
      expect(tag).toContain(`nonce="${nonce}"`);
    }
    // The router reads it back from here in the browser.
    expect(html).toContain(`<meta property="csp-nonce" content="${nonce}"/>`);
    expect((await fetchPage()).nonce).not.toBe(nonce);
  });

  it("is left out when the router is built outside a request", () => {
    // Start does this to resolve a redirect thrown from a server function.
    expect(getRouter().options.ssr?.nonce).toBeUndefined();
  });
});
