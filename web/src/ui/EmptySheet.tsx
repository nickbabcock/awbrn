import type { ReactNode } from "react";
import { css } from "#styled/css";

/** Stands where a list would, when there is nothing to list. */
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
  const Heading = `h${headingLevel}` as const;
  return (
    <div className={css(styles.empty)}>
      {art}
      <div>
        <Heading className={css(styles.title)}>{title}</Heading>
        {description ? (
          <p className={css({ textStyle: "body", color: "text.secondary" })}>{description}</p>
        ) : null}
      </div>
      {action ? <div className={css(styles.actions)}>{action}</div> : null}
    </div>
  );
}

const styles = {
  empty: css.raw({
    display: "flex",
    flexDirection: "column",
    alignItems: "flex-start",
    justifyContent: "center",
    gap: "4",
    padding: "7",
    borderColor: "rule.strong",
    borderStyle: "dashed",
    borderWidth: "1px",
    backgroundColor: "sheet",
  }),
  title: css.raw({
    fontSize: "18",
    fontStretch: "100%",
    fontWeight: "700",
    letterSpacing: "0",
    lineHeight: "1.45",
  }),
  actions: css.raw({
    display: "flex",
    flexWrap: "wrap",
    alignItems: "center",
    gap: "2",
    marginBlockStart: "1",
  }),
};
