import { Banner } from "@astryxdesign/core/Banner";
import { EmptyState } from "@astryxdesign/core/EmptyState";
import { Icon } from "@astryxdesign/core/Icon";
import * as stylex from "@stylexjs/stylex";
import type { StyleXStyles } from "@stylexjs/stylex";
import type { ReactNode } from "react";
import { IconRefresh } from "#/ui/icons.tsx";

export function EmptySheet({
  action,
  art,
  description,
  headingLevel = 2,
  title,
}: {
  action?: ReactNode;
  art?: ReactNode;
  description?: string;
  headingLevel?: 1 | 2 | 3 | 4;
  title: string;
}) {
  return (
    <EmptyState
      actions={action}
      description={description}
      headingLevel={headingLevel}
      icon={art}
      title={title}
      xstyle={styles.empty}
    />
  );
}

export function ProblemBanner({
  action,
  description,
  icon,
  status = "error",
  title,
  xstyle,
}: {
  action?: ReactNode;
  description?: ReactNode;
  icon?: ReactNode;
  status?: "error" | "warning" | "success" | "info";
  title: ReactNode;
  xstyle?: StyleXStyles;
}) {
  return (
    <Banner
      description={description}
      endContent={action}
      icon={icon ?? (status === "error" ? <Icon icon={IconRefresh} /> : undefined)}
      role={status === "error" ? "alert" : undefined}
      status={status}
      title={title}
      xstyle={xstyle}
    />
  );
}

const styles = stylex.create({
  empty: {
    alignItems: "flex-start",
    textAlign: "start",
    padding: "28px",
  },
});
