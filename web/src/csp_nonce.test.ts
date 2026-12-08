import { describe, expect, it, vi } from "vitest";

/**
 * The nonce's whole path through the worker: made in src/server.ts, handed to
 * Start as the request's context, read by the router (src/router.tsx), written
 * into every script of the rendered page, and named by the page's policy.
 *
 * The app's routes are swapped for a bare document, since the worker tests do
 * not compile StyleX, and development's seeding is skipped.
 */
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
const { PAGE_POLICY_HEADER } = await import("#/security_headers.ts");

const CALLER_NONCE = "not-the-pages-nonce";

async function fetchPage() {
  // The entry makes its own nonce: one the caller passes is not the page's.
  const response = await worker.fetch(
    new Request("https://awbrn.example/", { headers: { Accept: "text/html" } }),
    { context: { nonce: CALLER_NONCE } },
  );
  const html = await response.text();
  const policy = response.headers.get(PAGE_POLICY_HEADER) ?? "";
  const nonce = /'nonce-([^']+)'/.exec(policy)?.[1];
  const scripts = [...html.matchAll(/<script\b[^>]*>/g)].map(([tag]) => tag);
  return { response, html, nonce, scripts };
}

describe("a page's nonce", () => {
  it("is on every script of the page, and named by its policy", async () => {
    const { response, html, nonce, scripts } = await fetchPage();

    expect(response.status).toBe(200);
    expect(nonce).toMatch(/^[A-Za-z0-9+/]{22}==$/);
    expect(html).not.toContain(CALLER_NONCE);
    // The head's script, the router's hydration data and the entry module.
    expect(scripts.length).toBeGreaterThanOrEqual(3);
    for (const tag of scripts) {
      expect(tag).toContain(`nonce="${nonce}"`);
    }
    // The router reads it back from here in the browser.
    expect(html).toContain(`<meta property="csp-nonce" content="${nonce}"/>`);
  });

  it("is new for every page", async () => {
    const first = await fetchPage();
    const second = await fetchPage();

    expect(first.nonce).toBeDefined();
    expect(first.nonce).not.toBe(second.nonce);
  });

  it("is left out when the router is built outside a request", () => {
    // Start does this to resolve a redirect thrown from a server function.
    expect(getRouter().options.ssr?.nonce).toBeUndefined();
  });
});
