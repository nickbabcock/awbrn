import { Heading } from "@astryxdesign/core/Heading";
import { HStack } from "@astryxdesign/core/Stack";
import * as stylex from "@stylexjs/stylex";
import { getCoAbilities } from "#/co_abilities.ts";
import { getCoById } from "#/co_roster.ts";
import { awbrnVars } from "#/themes/awbrnTokens.stylex.ts";
import { pageLayout } from "#/ui/pageLayout.stylex.ts";

/** A commander's name and powers, over the faces it is picked from. */
export function CoBrief({ coId }: { coId: number | null }) {
  const co = getCoById(coId);
  const abilities = co ? getCoAbilities(co.key) : null;
  return (
    <HStack xstyle={styles.brief}>
      <Heading aria-live="polite" level={2} xstyle={styles.name}>
        {co ? co.displayName : "No commander"}
      </Heading>
      <p {...stylex.props(styles.powers)}>
        {abilities?.dayToDay ? `${abilities.dayToDay} ` : null}
        {[abilities?.power, abilities?.superPower].map((power) =>
          power ? (
            <span key={power.name}>
              <b>
                {power.name}, {power.stars} stars:
              </b>{" "}
              {power.effect}{" "}
            </span>
          ) : null,
        )}
      </p>
    </HStack>
  );
}

const styles = stylex.create({
  brief: {
    display: { default: "flex", [pageLayout.phoneMedia]: "block" },
    alignItems: "baseline",
    gap: "14px",
    // Room for the longest, so going from one commander to the next holds the faces still.
    minBlockSize: { default: "64px", [pageLayout.phoneMedia]: "132px" },
  },
  name: {
    flexShrink: 0,
    color: "inherit",
    fontSize: "26px",
    fontWeight: 900,
  },
  powers: {
    margin: 0,
    fontSize: awbrnVars.text14_5,
    fontWeight: 500,
    lineHeight: 1.4,
  },
});
