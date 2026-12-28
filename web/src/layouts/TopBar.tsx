import { Link } from "@tanstack/react-router";
import type { ClientSession } from "#/auth/session.ts";
import { useSignInSearch } from "#/auth/useSignInSearch.ts";
import { AccountMenu } from "#/layouts/AccountMenu.tsx";
import { RouterButton } from "#/ui/links.tsx";
import { AwaitingCount } from "#/ui/AwaitingCount.tsx";
import { sectionForPath, sectionsFor } from "#/ui/site_sections.ts";
import { css } from "#styled/css";

export function TopBar({
  awaiting,
  pathname,
  session,
}: {
  awaiting: number;
  pathname: string;
  session: ClientSession | null;
}) {
  const isSignedIn = session !== null;
  const current = sectionForPath(pathname, isSignedIn);
  const signInSearch = useSignInSearch();

  return (
    <header className={css(styles.header)}>
      <div className={css(styles.bar)}>
        <Link aria-label="AWBRN home" to="/" className={css(styles.brand)}>
          AWBRN
        </Link>
        <nav aria-label="Main navigation" className={css(styles.nav)}>
          {sectionsFor(isSignedIn).map((section) => {
            const isCurrent = current?.id === section.id;
            return (
              <Link
                aria-current={isCurrent ? "page" : undefined}
                key={section.id}
                to={section.to}
                className={css(
                  styles.navItem,
                  isCurrent && styles.current,
                  section.isMinor && styles.minor,
                )}
              >
                {section.label}
                {section.id === "play" ? <AwaitingCount count={awaiting} /> : null}
              </Link>
            );
          })}
        </nav>
        <span className={css(styles.end)}>
          {session ? (
            <AccountMenu session={session} />
          ) : pathname.startsWith("/auth") ? null : (
            <RouterButton
              label="Sign in"
              search={signInSearch}
              size="sm"
              to="/auth"
              variant="secondary"
            />
          )}
        </span>
      </div>
    </header>
  );
}

const styles = {
  // Its ground runs under the status bar and to the screen's sides, as a phone app's does.
  header: css.raw({
    position: "sticky",
    insetBlockStart: "0",
    zIndex: "10",
    paddingBlockStart: "[env(safe-area-inset-top, 0px)]",
    paddingInline: "[env(safe-area-inset-left, 0px) env(safe-area-inset-right, 0px)]",
    backgroundColor: "ink.900",
  }),
  bar: css.raw({
    display: "var(--top-bar-display)",
    alignItems: "center",
    gap: { base: "[22px]", _belowRail: "3" },
    inlineSize: "100%",
    blockSize: "{sizes.topBar}",
    paddingInline: { base: "6", _phone: "4" },
    color: "text.body",
  }),
  brand: css.raw({
    position: "relative",
    alignSelf: "stretch",
    display: "inline-flex",
    alignItems: "center",
    gap: "2.5",
    flexShrink: "0",
    color: "text.body",
    textDecoration: "none",
    fontSize: { base: "20", _phone: "18" },
    fontWeight: "900",
    fontStretch: "125%",
    letterSpacing: "-0.025em",
  }),
  nav: css.raw({
    display: { base: "flex", _phone: "none" },
    alignItems: "stretch",
    alignSelf: "stretch",
    gap: "0.5",
  }),
  navItem: css.raw({
    position: "relative",
    display: "inline-flex",
    alignItems: "center",
    gap: "2",
    paddingInline: "3",
    color: { base: "text.body", _hover: "text", _active: "text" },
    textDecoration: "none",
    fontSize: "15",
    fontWeight: "650",
    whiteSpace: "nowrap",
    transitionProperty: "color",
    transitionDuration: { base: "90ms", _reducedMotion: "0s" },
    transitionTimingFunction: "step",
  }),
  // The full bar needs about 900px signed in; home keeps these a press away.
  minor: css.raw({ display: { base: "inline-flex", _narrowTopBar: "none" } }),
  current: css.raw({
    color: { base: "text", _hover: "text", _active: "text" },
    fontWeight: "850",
    _after: {
      content: '""',
      position: "absolute",
      insetInline: "10px",
      insetBlockEnd: "0",
      blockSize: "3px",
      backgroundColor: "text",
    },
  }),
  end: css.raw({ display: "flex", alignItems: "center", gap: "3", marginInlineStart: "auto" }),
};
