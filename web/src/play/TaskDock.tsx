import type { ReactNode } from "react";
import { ShellMode } from "#/ui/ShellMode.tsx";
import { css } from "#styled/css";

/**
 * The task dock (phone only) keeps the choice so far and its key under the
 * thumb while a long form scrolls. It takes the task shell, so the tab bar
 * steps aside only while a dock stands in for it. A screen puts the dock last
 * in its page so it sticks to the bottom of the screen.
 */
export function TaskDock({
  keys,
  label,
  line = null,
}: {
  keys: ReactNode;
  label: string;
  line?: ReactNode;
}) {
  return (
    <section aria-label={label} className={css(styles.dock)}>
      <ShellMode mode="task" />
      {line === null ? null : <div className={css(styles.line)}>{line}</div>}
      <div className={css(styles.keys)}>{keys}</div>
    </section>
  );
}

const styles = {
  dock: css.raw({
    display: { base: "none", _phone: "grid" },
    position: "sticky",
    insetBlockEnd: "0",
    zIndex: "20",
    gap: "2.5",
    marginInline: "[calc(16px * -1)]",
    // At the end of the page the dock meets the footer: it takes the paper
    // page's phone foot rather than leaving a band of empty paper between them.
    marginBlockEnd: "[calc(40px * -1)]",
    paddingBlockStart: "3",
    paddingInline: "4",
    paddingBlockEnd: "[calc({spacing.3} + env(safe-area-inset-bottom, 0px))]",
    backgroundColor: "sheet",
  }),
  line: css.raw({ display: "flex", alignItems: "center", gap: "2.5", minInlineSize: "0" }),
  keys: css.raw({ display: "flex", gap: "2" }),
};
