import { getFactionByCode } from "#/factions.ts";
import { othersUnitName } from "#/matches/components/transition_summary.ts";
import type {
  AttackAim,
  AttackForecast,
  AttackPreviewChanged,
  DamageBracket,
  UnitActionOption,
} from "#/wasm/awbrn_wasm.js";

/**
 * How an engagement is worded.
 *
 * The numbers themselves are AWVM's and are never computed here. What this
 * decides is only how they read: what a bracket of one value looks like, and
 * how the whole prediction is said in a sentence for a reader who gets the row
 * rather than its layout.
 */

/** The exchange under the crosshair, or null while none is aimed at. */
export function aimedAttack(preview: AttackPreviewChanged | null): AttackAim | null {
  return preview?.aimed === undefined ? null : (preview.targets[preview.aimed] ?? null);
}

/**
 * Whether the orders on offer are only the aim a press holds: one attack, on
 * the target aimed at, which the forecast and Fire already put to the player.
 */
export function isHeldAim(
  options: readonly UnitActionOption[] | undefined,
  aim: AttackAim | null,
): boolean {
  if (aim === null || options?.length !== 1) return false;
  const { action } = options[0]!;
  return action.type === "move" && action.action.type === "attack";
}

const span = ({ low, high }: DamageBracket) => (low === high ? `${low}` : `${low}–${high}`);

/** What the strike deals: `55–64`, or `52+` against health the player is not shown. */
export function dealFigure({ damage, healthHidden }: AttackForecast): string {
  return healthHidden ? `${shownBound(damage.low)}+` : span(damage);
}

/** What comes back: `0–6`, `up to 7` from hidden health, or null where nothing answers. */
export function takeFigure({ counter, healthHidden }: AttackForecast): string | null {
  if (!counter) return null;
  return healthHidden ? `up to ${shownBound(counter.high)}` : span(counter);
}

/**
 * Whether the target is destroyed, claiming only what holds at every health
 * and roll the player cannot see. Null where it survives, as its HP shows, and
 * where its health is hidden.
 */
export function outcomeWords(forecast: AttackForecast): string | null {
  if (forecast.destroys) return "Destroyed";
  if (forecast.healthHidden) return null;
  if (forecast.destroyedFrom !== undefined) return `Destroyed on ${forecast.destroyedFrom}+`;
  return forecast.mayDestroy ? "Might be destroyed" : null;
}

/** What the reply does to the unit that fires, when it can finish it. */
export function replyWords(forecast: AttackForecast, attacker: string): string | null {
  if (forecast.counterDestroys) return `Your ${attacker} is destroyed`;
  return forecast.counterMayDestroy ? `Your ${attacker} might be destroyed` : null;
}

/**
 * The target's ten HP after the strike: the ones sure to be left, the ones
 * that might be, and the rest. Null where its health is hidden, where it is a
 * tile, which has none to show, and where it is sure to be destroyed.
 */
export function healthBoxes({
  destroys,
  healthLeft,
}: AttackForecast): ("left" | "might" | "gone")[] | null {
  if (!healthLeft || destroys) return null;
  return Array.from({ length: 10 }, (_, index) =>
    index < healthLeft.low ? "left" : index < healthLeft.high ? "might" : "gone",
  );
}

/** `65 – 75%`, or one number when no commander in the exchange grants luck. */
export function formatBracket(bracket: DamageBracket): string {
  return bracket.low === bracket.high ? `${bracket.low}%` : `${bracket.low} – ${bracket.high}%`;
}

/**
 * Whether the reply can finish the unit that fires: `lost` when even its
 * weakest roll does, `risk` when its strongest does.
 */
export function counterLoss(forecast: AttackForecast): "lost" | "risk" | null {
  if (forecast.counterDestroys) return "lost";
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
  const isBound = forecast.healthHidden;
  // The tile tells two targets of one kind and health apart.
  const on = tile ? ` on ${tile.x + 1}, ${tile.y + 1}` : "";
  const who =
    target.type === "unit"
      ? `${targetName(target.name, target.factionCode, ownerOf)}${on}${isBound ? ", health hidden" : ` at ${target.health} HP`}`
      : `${target.name}${on}`;
  // A unit whose health is hidden may be at its last point, so nearly every
  // strike possibly destroys it, and saying so says nothing.
  const outcome = forecast.destroys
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
    : forecast.destroys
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
