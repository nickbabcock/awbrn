import { TextLink } from "#/ui/links.tsx";
import { css } from "#styled/css";

export function SiteFooter() {
  return (
    <footer className={css(styles.footer)}>
      <TextLink to="/about" css={styles.about}>
        About
      </TextLink>
    </footer>
  );
}

const styles = {
  about: css.raw({
    display: "inline-flex",
    alignItems: "center",
    minBlockSize: { _phone: "44px" },
  }),
  footer: css.raw({
    display: "var(--footer-display)",
    alignItems: "center",
    justifyContent: { base: "flex-end", _phone: "flex-start" },
    paddingBlock: { base: "[20px 28px]", _phone: "[16px 20px]" },
    paddingInlineStart: {
      base: "[max(32px, env(safe-area-inset-left, 0px))]",
      _phone: "[max(16px, env(safe-area-inset-left, 0px))]",
    },
    paddingInlineEnd: {
      base: "[max(32px, env(safe-area-inset-right, 0px))]",
      _phone: "[max(16px, env(safe-area-inset-right, 0px))]",
    },
    borderBlockStartColor: "rule",
    borderBlockStartStyle: "solid",
    borderBlockStartWidth: "1px",
    fontSize: { base: "13", _phone: "12.5" },
  }),
};
