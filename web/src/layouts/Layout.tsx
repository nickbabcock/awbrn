import { useQuery } from "@tanstack/react-query";
import { useRouterState } from "@tanstack/react-router";
import type { ReactNode } from "react";
import { useAppSession } from "#/auth/useAppSession.ts";
import { matchesAwaitingQueryOptions } from "#/matches/matches.queries.ts";
import { usePlayerNotifications, useTabBadge } from "#/players/player_notifications.ts";
import { NewVersionNotice } from "#/matches/components/MatchFrame.tsx";
import { useNewVersionUnsaid } from "#/sockets/use_reconnecting_socket.ts";
import { SiteFooter } from "#/layouts/SiteFooter.tsx";
import { TabBar } from "#/layouts/TabBar.tsx";
import { TopBar } from "#/layouts/TopBar.tsx";
import { useRouteShellMode } from "#/layouts/useRouteShellMode.ts";
import { ShellMode } from "#/ui/ShellMode.tsx";
import { useArrivalFocus } from "#/ui/arrivalFocus.ts";
import { css } from "#styled/css";

/**
 * A screen that is not an ordinary page says so with `<ShellMode>`; the root reads
 * that marker with `:has()` and hides the chrome that screen does not want, in
 * the first paint.
 */
export function Layout({ children }: { children: ReactNode }) {
  const session = useAppSession();
  const pathname = useRouterState({ select: (state) => state.location.pathname });
  // The router writes the page's title once its loader settles, which can be
  // after the address changed, so the badge is put back in front of each title.
  const routeTitle = useRouterState({ select: (state) => deepestTitle(state.matches) });
  // Every match reports a turn change to the player's own socket, which is what
  // re-reads the awaiting count; it polls only while the socket is down.
  const socketStatus = usePlayerNotifications(session !== null);
  const { data: awaitingData } = useQuery({
    ...matchesAwaitingQueryOptions(socketStatus === "connected"),
    enabled: session !== null,
  });
  const awaiting = session !== null ? (awaitingData?.awaiting ?? 0) : 0;
  // A tab of an old build hears no more on its socket, so it asks for a
  // reload, unless the page says so itself.
  const isNewVersionOut = useNewVersionUnsaid();
  useTabBadge(awaiting, `${pathname}\n${routeTitle ?? ""}`);
  const routeShellMode = useRouteShellMode();
  useArrivalFocus();

  return (
    <div className={css(styles.root, isNewVersionOut && styles.rootNoticed)}>
      {routeShellMode ? <ShellMode mode={routeShellMode} /> : null}
      <a className={css(styles.skip)} href="#main">
        Skip to content
      </a>
      <TopBar awaiting={awaiting} pathname={pathname} session={session} />
      <main className={css(styles.main)} id="main" tabIndex={-1}>
        <div className={css(styles.content)}>
          {isNewVersionOut ? (
            <div className={css(styles.newVersion)}>
              <NewVersionNotice />
            </div>
          ) : null}
          {children}
        </div>
        <SiteFooter />
      </main>
      <TabBar awaiting={awaiting} isSignedIn={session !== null} pathname={pathname} />
    </div>
  );
}

const styles = {
  // At least as tall as the window, so a short page still puts its foot at the
  // bottom of the screen.
  root: css.raw({
    display: "flex",
    flexDirection: "column",
    minBlockSize: "100dvh",
    overflow: "clip",
    "--top-bar-display": "flex",
    "--tab-bar-display": "grid",
    "--footer-display": "flex",
    "--top-bar-space": "{sizes.topBar}",
    "--tab-bar-space": "{sizes.tabBar}",
    "--notice-space": "0px",
    _taskShell: { "--tab-bar-display": "none", "--tab-bar-space": "0px" },
    _pushedShell: {
      "--top-bar-display": "none",
      "--tab-bar-display": "none",
      "--footer-display": "none",
      "--top-bar-space": "0px",
      "--tab-bar-space": "0px",
    },
  }),
  // A screen as tall as the window takes this off its height.
  rootNoticed: css.raw({ "--notice-space": "64px" }),
  skip: css.raw({
    position: "absolute",
    insetBlockStart: { base: "-100px", _focusVisible: "8px" },
    insetInlineStart: "8px",
    zIndex: "70",
    paddingBlock: "2",
    paddingInline: "4",
    backgroundColor: "sheet",
    color: "text",
  }),
  main: css.raw({
    display: "flex",
    flexDirection: "column",
    flexGrow: "1",
    minInlineSize: "0",
    // The fixed tab bar covers the bottom of the page on a phone.
    paddingBlockEnd: {
      base: "[env(safe-area-inset-bottom, 0px)]",
      _phone: "[calc(var(--tab-bar-space) + env(safe-area-inset-bottom, 0px))]",
    },
  }),
  content: css.raw({ display: "flex", flexDirection: "column", flexGrow: "1", minInlineSize: "0" }),
  // Held under the top bar, so a reader far down the page still sees it.
  newVersion: css.raw({
    display: "grid",
    blockSize: "var(--notice-space)",
    position: "sticky",
    insetBlockStart: "calc(var(--top-bar-space) + env(safe-area-inset-top, 0px))",
    zIndex: "1",
  }),
};

/** The title the router puts on the page: the deepest route's that names one. */
function deepestTitle(
  matches: readonly { meta?: ReadonlyArray<{ title?: string } | undefined> }[],
) {
  for (let index = matches.length - 1; index >= 0; index--) {
    const title = matches[index]?.meta?.find((tag) => tag?.title)?.title;
    if (title) return title;
  }
  return null;
}
