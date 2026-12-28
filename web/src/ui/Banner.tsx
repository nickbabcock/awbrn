import type { ReactNode } from "react";
import { Button } from "#/ui/Button.tsx";
import { IconCheck, IconClose, IconInfo, IconRefresh, IconWarn } from "#/ui/icons.tsx";
import { css, cva } from "#styled/css";
import type { SystemStyleObject } from "#styled/types";

const ICONS = { error: IconRefresh, warning: IconWarn, success: IconCheck, info: IconInfo };

/** News about the page or the panel it stands in. An error is read out at once. */
export function Banner({
  action,
  css: override,
  description,
  icon,
  onDismiss,
  onRetry,
  status = "error",
  title,
}: {
  css?: SystemStyleObject;
  description?: ReactNode;
  icon?: ReactNode;
  onDismiss?: () => void;
  status?: keyof typeof ICONS;
  title: ReactNode;
} & (
  | { action?: ReactNode; onRetry?: never }
  /** Draws the Retry key, busy until what it returns settles. */
  | { action?: never; onRetry: () => unknown }
)) {
  const Icon = ICONS[status];
  const end = onRetry ? <Button clickAction={onRetry} label="Retry" size="sm" /> : action;
  return (
    <div
      className={css(banner.raw({ status }), override)}
      role={status === "error" ? "alert" : "status"}
    >
      {icon ?? <Icon size={20} />}
      <div className={css(styles.words)}>
        <div className={css(styles.title)}>{title}</div>
        {description ? <div className={css({ textStyle: "supporting" })}>{description}</div> : null}
      </div>
      {end || onDismiss ? (
        <div className={css(styles.end)}>
          {end}
          {onDismiss ? (
            <Button
              icon={<IconClose />}
              isIconOnly
              label="Dismiss"
              onClick={onDismiss}
              size="sm"
              variant="ghost"
            />
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

const banner = cva({
  base: {
    display: "flex",
    flexWrap: "wrap",
    alignItems: "center",
    columnGap: "3",
    rowGap: "2",
    paddingBlock: "3",
    paddingInline: "4",
    borderStyle: "solid",
    borderWidth: "1px",
  },
  variants: {
    status: {
      error: { borderColor: "danger", backgroundColor: "danger.wash", color: "text" },
      warning: { borderColor: "warn", backgroundColor: "warn.wash", color: "warn" },
      success: { borderColor: "ok", backgroundColor: "ok.wash", color: "text" },
      info: { borderColor: "rule.strong", backgroundColor: "paper.well", color: "text" },
    },
  },
});

const styles = {
  words: css.raw({ flexGrow: "1", flexBasis: "0", minInlineSize: "0" }),
  title: css.raw({ fontSize: "14", fontWeight: "600", lineHeight: "1.3" }),
  // The key does not make the banner taller than its words.
  end: css.raw({ display: "flex", alignItems: "center", gap: "2", marginBlock: "[-4px]" }),
};
