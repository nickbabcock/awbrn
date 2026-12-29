/// <reference types="vite/client" />
import type { QueryClient } from "@tanstack/react-query";
import { HeadContent, Outlet, Scripts, createRootRouteWithContext } from "@tanstack/react-router";
import type { ReactNode } from "react";
import { sessionQueryOptions } from "#/auth/auth.queries.ts";
import { DefaultCatchBoundary } from "#/components/DefaultCatchBoundary.tsx";
import { NotFound } from "#/components/NotFound.tsx";
import { GameRuntimeProvider } from "#/engine/runtime_context.tsx";
import { Layout } from "#/layouts/Layout.tsx";
import { SITE_NAME, siteHeadMeta } from "#/site_head.ts";
import { matchesAwaitingQueryOptions } from "#/matches/matches.queries.ts";
import archivoUrl from "@fontsource-variable/archivo/files/archivo-latin-standard-normal.woff2?url";
import styles from "#/styles/index.css?url";

// Stops Zod's probe for eval, which the content policy refuses and the console logs. It is inline
// because the bundler runs chunks that define schemas before a module could call z.config().
const ZOD_JITLESS = "globalThis.__zod_globalConfig = { jitless: true };";

export const Route = createRootRouteWithContext<{
  queryClient: QueryClient;
}>()({
  head: () => ({
    meta: [
      { charSet: "utf-8" },
      // viewport-fit=cover lets the bars run under the notch and the home
      // indicator; the shell pads them with the safe-area insets.
      { name: "viewport", content: "width=device-width, initial-scale=1, viewport-fit=cover" },
      { name: "theme-color", content: "#131118" },
      { name: "color-scheme", content: "dark" },
      { title: SITE_NAME },
      ...siteHeadMeta(),
    ],
    links: [
      { rel: "stylesheet", href: styles },
      {
        rel: "preload",
        href: archivoUrl,
        as: "font",
        type: "font/woff2",
        crossOrigin: "anonymous",
      },
      { rel: "icon", href: "/favicon.svg", type: "image/svg+xml" },
    ],
    scripts: [{ children: ZOD_JITLESS }],
  }),
  loader: async ({ context }) => {
    const session = await context.queryClient.ensureQueryData(sessionQueryOptions());
    // The count on Play paints with the first frame, on every page and width,
    // rather than popping in once the client asks for it. A count already in
    // the cache stands; the shell's own query keeps it current.
    if (session) {
      await context.queryClient.prefetchQuery({
        ...matchesAwaitingQueryOptions(false),
        staleTime: Number.POSITIVE_INFINITY,
      });
    }
    // The time the page is drawn at, for `usePageNow`.
    return { renderedAt: Date.now() };
  },
  errorComponent: DefaultCatchBoundary,
  notFoundComponent: () => <NotFound />,
  component: RootComponent,
  shellComponent: RootDocument,
});

function RootComponent() {
  return (
    <GameRuntimeProvider>
      <Layout>
        <Outlet />
      </Layout>
    </GameRuntimeProvider>
  );
}

function RootDocument({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <head>
        <HeadContent />
      </head>
      <body>
        <div id="app-root">{children}</div>
        <Scripts />
      </body>
    </html>
  );
}
