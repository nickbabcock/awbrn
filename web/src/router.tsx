import { QueryClient } from "@tanstack/react-query";
import { createRouter } from "@tanstack/react-router";
import { getGlobalStartContext } from "@tanstack/react-start";
import { setupRouterSsrQueryIntegration } from "@tanstack/react-router-ssr-query";
import { DefaultCatchBoundary } from "#/components/DefaultCatchBoundary.tsx";
import { NotFound } from "#/components/NotFound.tsx";
import { routeTree } from "./routeTree.gen";

/** The nonce src/server.ts made for this request; undefined in the browser. */
function requestNonce(): string | undefined {
  // Start types the request context from what the app registers, and this app
  // registers none: the nonce is the one key Start itself sets aside there.
  let context: { nonce?: unknown } | undefined;
  try {
    context = getGlobalStartContext() as { nonce?: unknown } | undefined;
  } catch {
    // Start can build a router outside a request's context: to resolve a
    // redirect thrown from a server function or a request middleware, after
    // the request's own scope has ended. A redirect renders no page and needs
    // no nonce.
    return undefined;
  }
  return typeof context?.nonce === "string" ? context.nonce : undefined;
}

export function getRouter() {
  const queryClient: QueryClient = new QueryClient({
    defaultOptions: {
      queries: {
        staleTime: 60_000,
        refetchOnWindowFocus: false,
        refetchOnReconnect: (): boolean => !queryClient.isMutating(),
      },
    },
  });

  const router = createRouter({
    routeTree,
    // The page's inline scripts carry the nonce its content policy names,
    // which src/server.ts puts in Start's request context. Only the server
    // knows it here; in the browser the router reads it back from the page.
    ssr: { nonce: requestNonce() },
    defaultPreload: "intent",
    defaultErrorComponent: DefaultCatchBoundary,
    defaultNotFoundComponent: () => <NotFound />,
    scrollRestoration: true,
    context: { queryClient },
  });

  setupRouterSsrQueryIntegration({
    router,
    queryClient,
  });

  return router;
}
