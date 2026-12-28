import { Link } from "@tanstack/react-router";
import { AwaitingCount } from "#/ui/AwaitingCount.tsx";
import { sectionForPath, sectionsFor } from "#/ui/site_sections.ts";
import { css } from "#styled/css";

export function TabBar({
  awaiting,
  isSignedIn,
  pathname,
}: {
  awaiting: number;
  isSignedIn: boolean;
  pathname: string;
}) {
  const current = sectionForPath(pathname, isSignedIn);
  // A visitor has fewer sections, so all of them fit.
  const tabs = sectionsFor(isSignedIn).filter((section) => !isSignedIn || !section.isMinor);

  return (
    <nav aria-label="Main navigation" className={css(styles.bar)}>
      {tabs.map((tab) => (
        <Link
          aria-current={tab.id === current?.id ? "page" : undefined}
          key={tab.id}
          to={tab.to}
          className={css(styles.tab, tab.id === current?.id && styles.current)}
        >
          <tab.icon size={22} />
          {tab.label}
          {tab.id === "play" ? <AwaitingCount count={awaiting} css={styles.count} /> : null}
        </Link>
      ))}
    </nav>
  );
}

const styles = {
  bar: css.raw({
    display: { base: "none", _phone: "var(--tab-bar-display)" },
    gridAutoFlow: "column",
    gridAutoColumns: "minmax(0, 1fr)",
    position: "fixed",
    insetInline: "0",
    insetBlockEnd: "0",
    zIndex: "40",
    blockSize: "calc({sizes.tabBar} + env(safe-area-inset-bottom, 0px))",
    paddingBlockEnd: "[env(safe-area-inset-bottom, 0px)]",
    paddingInline: "[env(safe-area-inset-left, 0px) env(safe-area-inset-right, 0px)]",
    backgroundColor: "ink.900",
    borderBlockStartColor: "ink.950",
    borderBlockStartStyle: "solid",
    borderBlockStartWidth: "1px",
  }),
  tab: css.raw({
    position: "relative",
    display: "flex",
    flexDirection: "column",
    alignItems: "center",
    justifyContent: "center",
    gap: "1",
    minInlineSize: "0",
    color: "text.secondary",
    textDecoration: "none",
    fontSize: "11.5",
    fontWeight: "650",
    whiteSpace: "nowrap",
  }),
  current: css.raw({
    color: "text",
    _before: {
      content: '""',
      position: "absolute",
      insetBlockStart: "0",
      insetInline: "22%",
      blockSize: "3px",
      backgroundColor: "text",
    },
  }),
  count: css.raw({
    position: "absolute",
    insetBlockStart: "{spacing.1.5}",
    insetInlineStart: "calc(50% + {spacing.1.5})",
    blockSize: "18px",
    minInlineSize: "18px",
    fontSize: "11",
  }),
};
