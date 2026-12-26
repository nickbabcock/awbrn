import { Icon } from "@astryxdesign/core/Icon";
import { borderVars, spacingVars, typeScaleVars } from "@astryxdesign/core/theme/tokens.stylex";
import * as stylex from "@stylexjs/stylex";
import { Link } from "@tanstack/react-router";
import { awbrnVars } from "#/themes/awbrnTokens.stylex.ts";
import { AwaitingCount } from "#/ui/AwaitingCount.tsx";
import { pageLayout } from "#/ui/pageLayout.stylex.ts";
import { shellVars } from "#/ui/shell.stylex.ts";
import { sectionForPath, sectionsFor } from "#/ui/site_sections.ts";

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
    <nav aria-label="Main navigation" {...stylex.props(styles.bar, styles.columns(tabs.length))}>
      {tabs.map((tab) => (
        <Link
          aria-current={tab.id === current?.id ? "page" : undefined}
          key={tab.id}
          to={tab.to}
          {...stylex.props(styles.tab, tab.id === current?.id && styles.current)}
        >
          <Icon icon={tab.icon} size="lg" xstyle={styles.icon} />
          {tab.label}
          {tab.id === "play" ? <AwaitingCount count={awaiting} xstyle={styles.count} /> : null}
        </Link>
      ))}
    </nav>
  );
}

const styles = stylex.create({
  columns: (count: number) => ({
    gridTemplateColumns: `repeat(${count}, minmax(0, 1fr))`,
  }),
  bar: {
    display: {
      default: "none",
      [pageLayout.phoneMedia]: shellVars.tabBarDisplay,
    },
    position: "fixed",
    insetInline: 0,
    insetBlockEnd: 0,
    zIndex: pageLayout.tabBarLayer,
    blockSize: `calc(${pageLayout.tabBarHeight} + env(safe-area-inset-bottom, 0px))`,
    paddingBlockEnd: "env(safe-area-inset-bottom, 0px)",
    paddingInline: "env(safe-area-inset-left, 0px) env(safe-area-inset-right, 0px)",
    backgroundColor: awbrnVars.ink900,
    borderBlockStartColor: awbrnVars.ink950,
    borderBlockStartStyle: "solid",
    borderBlockStartWidth: borderVars["--border-width"],
  },
  tab: {
    position: "relative",
    display: "flex",
    flexDirection: "column",
    alignItems: "center",
    justifyContent: "center",
    gap: spacingVars["--spacing-1"],
    minInlineSize: 0,
    color: awbrnVars.textOnInkSecondary,
    textDecoration: "none",
    fontFamily: awbrnVars.fontUi,
    fontSize: awbrnVars.textNav,
    fontWeight: typeScaleVars["--text-label-weight"],
    whiteSpace: "nowrap",
  },
  current: {
    color: awbrnVars.textOnInkStrong,
    "::before": {
      content: '""',
      position: "absolute",
      insetBlockStart: 0,
      insetInline: "22%",
      blockSize: awbrnVars.currentMark,
      backgroundColor: awbrnVars.textOnInkStrong,
    },
  },
  icon: {
    inlineSize: "22px",
    blockSize: "22px",
  },
  count: {
    position: "absolute",
    insetBlockStart: spacingVars["--spacing-1-5"],
    insetInlineStart: `calc(50% + ${spacingVars["--spacing-1-5"]})`,
    blockSize: "18px",
    minInlineSize: "18px",
    fontSize: awbrnVars.textMicro,
  },
});
