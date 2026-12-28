import { Link, useRouterState } from "@tanstack/react-router";
import type { ReactNode } from "react";
import { useAppSession } from "#/auth/useAppSession.ts";
import { sectionForPath, type SiteSection } from "#/ui/site_sections.ts";
import { css } from "#styled/css";
import { HStack, Stack } from "#styled/jsx";

/** One page: a centered measure with gutters that respect the safe-area insets. */
export function Page({
  children,
  width = "standard",
}: {
  children: ReactNode;
  width?: "standard" | "narrow";
}) {
  return (
    <div className={css(styles.frame, width === "standard" ? styles.standard : styles.narrow)}>
      {children}
    </div>
  );
}

/** The page title, its commands, and the other pages of its section as tabs. */
export function PageHeader({ actions, title }: { actions?: ReactNode; title: ReactNode }) {
  const pathname = useRouterState({ select: (state) => state.location.pathname });
  const isSignedIn = useAppSession() !== null;
  const section = sectionForPath(pathname, isSignedIn);

  return (
    <Stack gap="0" as="header">
      <div className={css(styles.head)}>
        <div className={css(styles.titleBlock)}>
          {/* Focus lands here after a route change (`#/ui/arrivalFocus.ts`). */}
          <h1 tabIndex={-1} className={css(styles.title)}>
            {title}
          </h1>
        </div>
        {actions ? (
          <HStack align="center" gap="2" wrap="wrap">
            {actions}
          </HStack>
        ) : null}
      </div>
      {section ? <SectionTabs pathname={pathname} section={section} /> : null}
    </Stack>
  );
}

function SectionTabs({ pathname, section }: { pathname: string; section: SiteSection }) {
  const { pages } = section;
  if (pages.length < 2) return null;
  const selected = pages.find((page) => page.matches(pathname))?.to ?? "";

  return (
    <nav aria-label={section.label} className={css(tabStyles.tabs)}>
      {pages.map((page) => (
        <Link
          activeOptions={{ exact: true }}
          aria-current={page.to === selected ? "page" : undefined}
          key={page.to}
          to={page.to}
          className={css(tabStyles.tab, page.to === selected && tabStyles.tabSelected)}
        >
          {page.label}
        </Link>
      ))}
    </nav>
  );
}

const styles = {
  frame: css.raw({
    display: "flex",
    flexDirection: "column",
    gap: "6",
    boxSizing: "border-box",
    inlineSize: "100%",
    marginInline: "auto",
    paddingInlineStart: {
      base: "[max(32px, env(safe-area-inset-left, 0px))]",
      _phone: "[max(16px, env(safe-area-inset-left, 0px))]",
    },
    paddingInlineEnd: {
      base: "[max(32px, env(safe-area-inset-right, 0px))]",
      _phone: "[max(16px, env(safe-area-inset-right, 0px))]",
    },
    paddingBlockStart: { base: "[36px]", _phone: "5" },
    paddingBlockEnd: { base: "[72px]", _phone: "10" },
  }),
  // The standard measure holds its gutters; the narrow one sets them outside.
  standard: css.raw({ maxInlineSize: "{sizes.page}" }),
  narrow: css.raw({ maxInlineSize: "calc({sizes.pageNarrow} + 2 * 32px)" }),
  head: css.raw({
    display: "flex",
    alignItems: "flex-end",
    justifyContent: "space-between",
    gap: "6",
    flexWrap: "wrap",
    marginBlockEnd: "4",
  }),
  // As wide as its words, so the focus ring on arrival hugs the title.
  title: css.raw({ alignSelf: "flex-start", maxInlineSize: "100%" }),
  // On a phone the title takes its own width, so a short title and its key
  // share one row and a long one still wraps the key under it.
  titleBlock: css.raw({
    display: "flex",
    flexDirection: "column",
    gap: "2",
    minInlineSize: "0",
    flexBasis: { base: "32rem", _phone: "auto" },
    flexGrow: "1",
  }),
};

/** The tabs of a section, or of a page. */
export const tabStyles = {
  // On a phone the strip bleeds to the screen edges and scrolls sideways
  // rather than wrapping.
  tabs: css.raw({
    display: "flex",
    gap: "1",
    marginInline: { base: "0", _phone: "[calc(16px * -1)]" },
    paddingInline: { base: "0", _phone: "[calc(16px - 6px)]" },
    overflowX: "auto",
    scrollbarWidth: "none",
    borderBlockEndColor: "rule",
    borderBlockEndStyle: "solid",
    borderBlockEndWidth: "1px",
  }),
  tab: css.raw({
    position: "relative",
    display: "inline-flex",
    alignItems: "center",
    minBlockSize: "44px",
    paddingBlock: "[10px 12px]",
    paddingInline: "3.5",
    color: { base: "text.secondary", _hover: "text", _active: "text" },
    textDecoration: "none",
    fontWeight: "600",
    whiteSpace: "nowrap",
  }),
  tabSelected: css.raw({
    color: { base: "text", _hover: "text", _active: "text" },
    _after: {
      content: '""',
      position: "absolute",
      insetInline: "10px",
      insetBlockEnd: "-1px",
      blockSize: "3px",
      backgroundColor: "mark",
    },
  }),
};
