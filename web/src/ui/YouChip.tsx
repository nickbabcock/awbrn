import { css } from "#styled/css";

/** YOU, ink on white: the viewer's own row, seat or profile. */
export function YouChip() {
  return <span className={css(styles.you)}>YOU</span>;
}

const styles = {
  you: css.raw({
    display: "inline-flex",
    alignItems: "center",
    flexShrink: "0",
    blockSize: "18px",
    paddingInline: "1.5",
    backgroundColor: "ink.100",
    color: "ink.900",
    fontSize: "11",
    fontWeight: "750",
    letterSpacing: "0.14em",
  }),
};
