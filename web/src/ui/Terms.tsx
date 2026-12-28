import { UiSprite } from "#/components/UiSprite.tsx";
import { IconFog } from "#/ui/icons.tsx";
import { css } from "#styled/css";

/** A match's terms as figures: the clock, Fog only when it is on, and the funds. */
export function Terms({
  clock,
  funds,
  hasFog,
}: {
  clock: string;
  funds: number | null;
  hasFog: boolean;
}) {
  return (
    <span className={css(styles.terms)}>
      <span className={css({ display: "flex" }, styles.item)}>{clock}</span>
      {hasFog ? (
        <span className={css({ display: "flex" }, styles.item, styles.fog)}>
          <IconFog size={12} />
          Fog
        </span>
      ) : null}
      {funds != null ? (
        <span className={css({ display: "flex" }, styles.item)}>
          <UiSprite name="Coin.png" />
          {funds.toLocaleString("en-US")}
        </span>
      ) : null}
    </span>
  );
}

const styles = {
  terms: css.raw({
    textStyle: "figure",
    display: "inline-flex",
    flexWrap: "wrap",
    alignItems: "center",
    gap: "[{spacing.1} {spacing.3}]",
    fontSize: "13",
    fontWeight: "650",
    lineHeight: "1.3",
    letterSpacing: "0.01em",
    whiteSpace: "normal",
  }),
  item: css.raw({ display: "inline-flex", alignItems: "center", gap: "1", whiteSpace: "nowrap" }),
  fog: css.raw({ fontWeight: "600" }),
};
