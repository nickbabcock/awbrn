import { getFactionByCode } from "#/factions.ts";
import { othersUnitName } from "#/matches/components/transition_summary.ts";
import type { AttackForecast, DamageBracket } from "#/wasm/awbrn_wasm.js";

/**
 * How an engagement is worded.
 *
 * The numbers themselves are AWVM's and are never computed here. What this
 * decides is only how they read: what a bracket of one value looks like, and
 * how the whole prediction is said in a sentence for a reader who gets the row
 * rather than its layout.
 */

/** `65 – 75%`, or one number when no commander in the exchange grants luck. */
export function formatBracket(bracket: DamageBracket): string {
  return bracket.low === bracket.high ? `${bracket.low}%` : `${bracket.low} – ${bracket.high}%`;
}

/**
 * Whether the reply can finish the unit that fires: `lost` when even its
 * weakest roll does, `risk` when its strongest does. Against hidden health
 * the reply is the most it could be, so a loss is only ever a risk.
 */
export function counterLoss(forecast: AttackForecast): "lost" | "risk" | null {
  if (forecast.counterDestroys) return forecast.assumesFullHealth ? "risk" : "lost";
  return forecast.counterMayDestroy ? "risk" : null;
}

/**
 * The most a share of a unit's health can be. A figure read against hidden
 * health is a bound, and a bound past the whole unit says no more than the
 * whole unit: `≤ 122%` is shown as `≤ 100%`. Only the words and the figures
 * shown are held to it; the forecast itself is the engine's, uncapped.
 */
const WHOLE_UNIT = 100;

/** A bound against hidden health, as it is shown and said. */
export function shownBound(value: number): number {
  return Math.min(value, WHOLE_UNIT);
}

/**
 * The whole engagement in one sentence.
 *
 * The visible row spends its width on numbers a player scans between; a screen
 * reader needs the same facts as prose. An order is an action, so its target
 * is named as an action line names another's unit: by its player (`Misty's
 * Tank`), from `ownerOf`, as the key's face names it, or as the enemy's where
 * no player is known. A board with no players, as the planner's, has only
 * armies, and names it by its army (`Blue Moon Tank`), as the board's lines
 * do.
 *
 * It carries the whole load now that the row itself is wordless: the visible
 * key says direction with a drawn arrow, which a reader who cannot see it needs
 * given as "back" or "first". A commander who answers first inverts the
 * exchange, and there is no other way to learn that from the row.
 */
export function engagementLabel(
  name: string,
  forecast: AttackForecast,
  tile?: { x: number; y: number },
  ownerOf?: (factionCode: string) => string | null,
): string {
  const target = forecast.target;
  const isBound = forecast.assumesFullHealth;
  // The tile tells two targets of one kind and health apart.
  const on = tile ? ` on ${tile.x + 1}, ${tile.y + 1}` : "";
  const who =
    target.type === "unit"
      ? `${targetName(target.name, target.factionCode, ownerOf)}${on}${isBound ? ", health hidden" : ` at ${target.health} HP`}`
      : `${target.name}${on}`;
  // Against hidden health neither kill can be known, so neither is claimed.
  const destroys = forecast.destroys && !isBound;
  const outcome = destroys
    ? ", destroying it"
    : forecast.mayDestroy && !isBound
      ? ", possibly destroying it"
      : "";
  const dealing = isBound
    ? `at least ${shownBound(forecast.damage.low)}%`
    : formatBracket(forecast.damage);
  // Not a counter of zero. Nothing answers at all, and a player spends a unit
  // differently knowing that. A destroyed target needs no such sentence: it is
  // already the reason nothing answers.
  const loss = counterLoss(forecast);
  const reply = forecast.counter
    ? `, taking ${isBound ? `at most ${shownBound(forecast.counter.high)}%` : formatBracket(forecast.counter)}${forecast.counterFirst ? " first" : " back"}${loss === "lost" ? ", losing your unit" : loss === "risk" ? ", possibly losing your unit" : ""}`
    : destroys
      ? ""
      : ", with no reply";
  return `${name} ${who}, dealing ${dealing}${outcome}${reply}`;
}

/** A target unit as an order names it: by its player, or its army where there are none. */
function targetName(
  kind: string,
  factionCode: string,
  ownerOf: ((factionCode: string) => string | null) | undefined,
): string {
  if (ownerOf) return othersUnitName(kind, ownerOf(factionCode), "seat");
  const army = getFactionByCode(factionCode)?.displayName;
  return army ? `${army} ${kind}` : kind;
}
