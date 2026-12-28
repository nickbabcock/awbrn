import { getCoById } from "#/co_roster.ts";
import { CoFace } from "#/components/CoFace.tsx";
import { getFactionById } from "#/factions.ts";
import type { ProfileCo } from "../schemas.ts";
import { css } from "#styled/css";
import { VisuallyHidden } from "#styled/jsx";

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
    <ul aria-label="Commanders" className={css(styles.list)}>
      {cos.map((co) => {
        const coKey = getCoById(co.coId)?.key ?? null;
        const factionCode = getFactionById(co.factionId)?.code ?? null;
        return (
          <li key={co.coId} className={css(styles.co)}>
            <CoFace coKey={coKey} factionCode={factionCode} css={styles.face} />
            <span aria-hidden="true" className={css(styles.record)}>
              {formatCoRecord(co)}
            </span>
            <VisuallyHidden>{recordLabel(co)}</VisuallyHidden>
          </li>
        );
      })}
    </ul>
  );
}

const styles = {
  list: css.raw({
    display: "flex",
    flexWrap: "wrap",
    gap: "[8px 18px]",
    maxInlineSize: { base: "none", _phone: "200px" },
    margin: "0",
    marginBlockStart: "2",
    padding: "0",
    listStyle: "none",
  }),
  co: css.raw({ display: "flex", alignItems: "center", gap: "2" }),
  // Its edge parts a face from a head of the same army.
  face: css.raw({ boxShadow: "0 0 0 2px currentColor" }),
  record: css.raw({ textStyle: "figure", fontSize: "15", fontWeight: "700" }),
};
