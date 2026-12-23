import { Stack } from "@astryxdesign/core/Stack";
import * as stylex from "@stylexjs/stylex";
import { Link } from "@tanstack/react-router";
import type { ClientSession } from "#/auth/session.ts";
import { useSignInSearch } from "#/auth/useSignInSearch.ts";
import { AccountMenu } from "#/layouts/AccountMenu.tsx";
import { awbrnVars } from "#/themes/awbrnTokens.stylex.ts";
import { RouterButton } from "#/ui/astryx-links.tsx";
import { AwaitingCount } from "#/ui/CountBadge.tsx";
import { pageLayout } from "#/ui/pageLayout.stylex.ts";
import { shellVars } from "#/ui/shell.stylex.ts";
import { sectionForPath, sectionsFor } from "#/ui/site_sections.ts";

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
    <header {...stylex.props(styles.bar)}>
      <Link aria-label="AWBRN home" to="/" {...stylex.props(styles.brand)}>
        AWBRN
      </Link>
      <nav aria-label="Main navigation" {...stylex.props(styles.nav)}>
        {sectionsFor(isSignedIn).map((section) => {
          const isCurrent = current?.id === section.id;
          return (
            <Link
              aria-current={isCurrent ? "page" : undefined}
              key={section.id}
              to={section.to}
              {...stylex.props(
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
      <Stack as="span" direction="horizontal" xstyle={styles.end}>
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
      </Stack>
    </header>
  );
}

const styles = stylex.create({
  bar: {
    display: shellVars.topBarDisplay,
    alignItems: "center",
    gap: {
      default: "22px",
      [pageLayout.belowRailMedia]: "12px",
    },
    inlineSize: "100%",
    blockSize: {
      default: pageLayout.topBarHeight,
      [pageLayout.phoneMedia]: pageLayout.topBarHeightPhone,
    },
    paddingInline: {
      default: "24px",
      [pageLayout.phoneMedia]: pageLayout.gutterPhone,
    },
    backgroundColor: awbrnVars.ink900,
    color: awbrnVars.textOnInk,
  },
  brand: {
    position: "relative",
    alignSelf: "stretch",
    display: "inline-flex",
    alignItems: "center",
    gap: "10px",
    flexShrink: 0,
    color: awbrnVars.textOnInk,
    textDecoration: "none",
    fontFamily: awbrnVars.fontUi,
    fontSize: {
      default: "20px",
      [pageLayout.phoneMedia]: "18px",
    },
    fontWeight: 900,
    fontStretch: "125%",
    letterSpacing: "-0.025em",
  },
  nav: {
    display: {
      default: "flex",
      [pageLayout.phoneMedia]: "none",
    },
    alignItems: "stretch",
    alignSelf: "stretch",
    gap: "2px",
  },
  navItem: {
    position: "relative",
    display: "inline-flex",
    alignItems: "center",
    gap: "8px",
    paddingInline: "12px",
    color: {
      default: awbrnVars.textOnInk,
      ":hover": { default: null, [pageLayout.hoverMedia]: awbrnVars.textOnInkStrong },
      ":active": awbrnVars.textOnInkStrong,
    },
    textDecoration: "none",
    fontSize: awbrnVars.text15,
    fontWeight: 650,
    whiteSpace: "nowrap",
    transitionProperty: "color",
    transitionDuration: {
      default: "90ms",
      [pageLayout.reducedMotionMedia]: "0s",
    },
    transitionTimingFunction: awbrnVars.easeStep,
  },
  // The full bar needs about 900px signed in; home keeps these a press away.
  minor: {
    display: { default: "inline-flex", "@media (max-width: 940px)": "none" },
  },
  current: {
    color: awbrnVars.textOnInkStrong,
    fontWeight: 850,
    "::after": {
      content: '""',
      position: "absolute",
      insetInline: "10px",
      insetBlockEnd: 0,
      blockSize: awbrnVars.currentMark,
      backgroundColor: awbrnVars.textOnInkStrong,
    },
  },
  end: {
    display: "flex",
    alignItems: "center",
    gap: "12px",
    marginInlineStart: "auto",
  },
});
