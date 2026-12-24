import { getFactionByCode } from "#/factions.ts";
import { othersUnitName } from "#/matches/components/transition_summary.ts";
import type {
  AttackAim,
  AttackForecast,
  AttackPreview,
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
export function aimedAttack(preview: AttackPreview | null): AttackAim | null {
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

/** `65–75`, or one figure when no commander in the exchange grants luck. */
export function span({ low, high }: { low: number; high: number }): string {
  return low === high ? `${low}` : `${low}–${high}`;
}

/** What the strike deals: `55–64`, or `52+` against health the player is not shown. */
export function dealFigure({ damage, healthHidden }: AttackForecast): string {
  return healthHidden ? `${shownBound(damage.low)}+` : span(damage);
}

/** What comes back: `0–6`, `up to 7` from hidden health, or null where nothing answers. */
export function takeFigure({ healthHidden, reply }: AttackForecast): string | null {
  if (!reply) return null;
  return healthHidden ? `up to ${shownBound(reply.damage.high)}` : span(reply.damage);
}

/**
 * Whether the target is destroyed, claiming only what holds at every health and roll the
 * player cannot see. Null where it survives or its health is hidden.
 */
export function outcomeWords(forecast: AttackForecast): string | null {
  if (forecast.fate === "falls") return "Destroyed";
  return forecast.fate === "mayFall" && !forecast.healthHidden ? "Might be destroyed" : null;
}

/** What the reply does to the unit that fires, when it can finish it. */
export function replyWords({ reply }: AttackForecast, attacker: string): string | null {
  if (reply?.attacker === "falls") return `Your ${attacker} is destroyed`;
  return reply?.attacker === "mayFall" ? `Your ${attacker} might be destroyed` : null;
}

/**
 * The target's ten HP after the strike: sure to be left, possibly left, and gone. Null where
 * there is none to show, or it is sure to be destroyed.
 */
export function healthBoxes({
  fate,
  healthLeft,
}: AttackForecast): ("left" | "might" | "gone")[] | null {
  if (!healthLeft || fate === "falls") return null;
  return Array.from({ length: 10 }, (_, index) =>
    index < healthLeft.low ? "left" : index < healthLeft.high ? "might" : "gone",
  );
}

/** A bound against hidden health says no more past the whole unit than at it. */
function shownBound(value: number): number {
  return Math.min(value, 100);
}

/**
 * The whole engagement in one sentence.
 *
 * An order names its target by its player (`Misty's Tank`), from `ownerOf`, or as the enemy's
 * where no player is known. A board with no players, as the planner's, names it by its army
 * (`Blue Moon Tank`).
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
  const outcome =
    forecast.fate === "falls"
      ? ", destroying it"
      : forecast.fate === "mayFall" && !isBound
        ? ", possibly destroying it"
        : "";
  const dealing = isBound ? `at least ${shownBound(forecast.damage.low)}` : span(forecast.damage);
  // No reply is not a reply of zero, and a destroyed target is already the reason for it.
  const reply = forecast.reply
    ? `, taking ${isBound ? `at most ${shownBound(forecast.reply.damage.high)}` : span(forecast.reply.damage)}%${forecast.reply.first ? " first" : " back"}${LOSS[forecast.reply.attacker]}`
    : forecast.fate === "falls"
      ? ""
      : ", with no reply";
  return `${name} ${who}, dealing ${dealing}%${outcome}${reply}`;
}

/** What the reply does to the unit that fires. */
const LOSS = {
  survives: "",
  mayFall: ", possibly losing your unit",
  falls: ", losing your unit",
};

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
