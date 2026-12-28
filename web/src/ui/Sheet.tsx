import type { ReactNode } from "react";
import { css } from "#styled/css";
import type { SystemStyleObject } from "#styled/types";

/**
 * A panel on paper; never put a sheet inside a sheet. Compose with `SheetHead`, `SheetBody`, `SheetRows` and
 * `SheetFoot`, which carry the sheet's gutters.
 */
export function Sheet({
  army,
  "aria-label": ariaLabel,
  "aria-labelledby": ariaLabelledBy,
  children,
  tone = "sheet",
  css: cssProp,
}: {
  /** For styles in the army's colors. */
  army?: string;
  "aria-label"?: string;
  "aria-labelledby"?: string;
  children: ReactNode;
  tone?: "sheet" | "well";
  css?: SystemStyleObject;
}) {
  return (
    <section
      aria-label={ariaLabel}
      aria-labelledby={ariaLabelledBy}
      data-army={army}
      className={css(styles.sheet, tone === "well" && styles.well, cssProp)}
    >
      {children}
    </section>
  );
}

export function SheetHead({ actions, children }: { actions?: ReactNode; children: ReactNode }) {
  return (
    <div className={css(styles.head)}>
      {children}
      {actions ? <div className={css(styles.headEnd)}>{actions}</div> : null}
    </div>
  );
}

export function SheetBody({
  children,
  css: cssProp,
}: {
  children: ReactNode;
  css?: SystemStyleObject;
}) {
  return <div className={css(styles.body, cssProp)}>{children}</div>;
}

/** `hasTopRule` draws a rule above the first row (under a head). */
export function SheetRows({
  children,
  hasTopRule = true,
}: {
  children: ReactNode;
  hasTopRule?: boolean;
}) {
  return <ul className={css(styles.rows, hasTopRule && rule)}>{children}</ul>;
}

export function SheetRow({
  children,
  css: cssProp,
}: {
  children: ReactNode;
  css?: SystemStyleObject;
}) {
  return <li className={css(styles.row, cssProp)}>{children}</li>;
}

export function SheetFoot({ children }: { children: ReactNode }) {
  return <div className={css(styles.foot)}>{children}</div>;
}

const rule = css.raw({
  borderBlockStartColor: "rule",
  borderBlockStartStyle: "solid",
  borderBlockStartWidth: "1px",
});

const styles = {
  sheet: css.raw({ minInlineSize: "0", overflow: "clip", backgroundColor: "sheet" }),
  well: css.raw({ backgroundColor: "paper.well" }),
  head: css.raw({
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    gap: "4",
    paddingBlockStart: { base: "4.5", _phone: "4" },
    paddingBlockEnd: { base: "3.5", _phone: "3" },
    paddingInline: { base: "5", _phone: "4" },
  }),
  headEnd: css.raw({ display: "flex", alignItems: "center", gap: "2", flexShrink: "0" }),
  body: css.raw({
    display: "flex",
    flexDirection: "column",
    paddingBlockEnd: { base: "5", _phone: "4" },
    paddingInline: { base: "5", _phone: "4" },
  }),
  rows: css.raw({ margin: "0", padding: "0", listStyle: "none" }),
  row: css.raw(rule, { borderBlockStartWidth: { base: "1px", _firstChild: "0" } }),
  foot: css.raw(rule, {
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    gap: "3",
    flexWrap: "wrap",
    paddingBlock: { base: "3.5", _phone: "3" },
    paddingInline: { base: "5", _phone: "4" },
  }),
};
