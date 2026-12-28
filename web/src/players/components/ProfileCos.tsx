import { Text } from "@astryxdesign/core/Text";
import { VisuallyHidden } from "@astryxdesign/core/VisuallyHidden";
import * as stylex from "@stylexjs/stylex";
import { getCoById } from "#/co_roster.ts";
import { CoFace } from "#/components/CoFace.tsx";
import { getFactionById } from "#/factions.ts";
import { awbrnVars } from "#/themes/awbrnTokens.stylex.ts";
import { figureStyles } from "#/ui/Figure.tsx";
import { pageLayout } from "#/ui/pageLayout.stylex.ts";
import type { ProfileCo } from "../schemas.ts";

/** `41–22`, with draws only when there are any (`28–19–1`). */
function formatCoRecord(co: Pick<ProfileCo, "wins" | "losses" | "draws">): string {
  return [co.wins, co.losses, ...(co.draws > 0 ? [co.draws] : [])].join("–");
}

function recordLabel(co: ProfileCo): string {
  const parts = [
    `${co.wins} ${co.wins === 1 ? "win" : "wins"}`,
    `${co.losses} ${co.losses === 1 ? "loss" : "losses"}`,
  ];
  if (co.draws > 0) parts.push(`${co.draws} ${co.draws === 1 ? "draw" : "draws"}`);
  return parts.join(", ");
}

/** The COs the player picks most, each on their most used army, with their record. */
export function ProfileCos({ cos }: { cos: readonly ProfileCo[] }) {
  return (
    <ul aria-label="Commanders" {...stylex.props(styles.list)}>
      {cos.map((co) => {
        const coKey = getCoById(co.coId)?.key ?? null;
        const factionCode = getFactionById(co.factionId)?.code ?? null;
        return (
          <li key={co.coId} {...stylex.props(styles.co)}>
            <CoFace coKey={coKey} factionCode={factionCode} xstyle={styles.face} />
            <Text
              aria-hidden="true"
              color="inherit"
              type="inherit"
              xstyle={[figureStyles.figure, styles.record]}
            >
              {formatCoRecord(co)}
            </Text>
            <VisuallyHidden>{recordLabel(co)}</VisuallyHidden>
          </li>
        );
      })}
    </ul>
  );
}

const styles = stylex.create({
  list: {
    display: "flex",
    flexWrap: "wrap",
    gap: "8px 18px",
    maxInlineSize: { default: "none", [pageLayout.phoneMedia]: "200px" },
    margin: 0,
    marginBlockStart: "8px",
    padding: 0,
    listStyle: "none",
  },
  co: {
    display: "flex",
    alignItems: "center",
    gap: "8px",
  },
  // Its edge parts a face from a head of the same army.
  face: {
    boxShadow: "0 0 0 2px currentColor",
  },
  record: {
    fontSize: awbrnVars.text15,
    fontWeight: 700,
  },
});
