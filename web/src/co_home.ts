import { coRoster, type CoRosterEntry } from "#/co_roster.ts";

/** The army each commander serves, which any map may set aside. */
const HOME: Record<string, readonly string[]> = {
  os: ["andy", "max", "sami", "nell", "hachi", "jake", "rachel"],
  bm: ["olaf", "grit", "colin", "sasha"],
  ge: ["eagle", "drake", "jess", "javier"],
  yc: ["kanbei", "sonja", "sensei", "grimm"],
  bh: ["sturm", "adder", "hawke", "lash", "flak", "jugger", "kindle", "koal", "von-bolt"],
};

/** Every commander, grouped by the army they serve. */
export const coHomeArmies: readonly { factionCode: string; cos: CoRosterEntry[] }[] =
  Object.entries(HOME).map(([factionCode, keys]) => ({
    factionCode,
    cos: keys.flatMap((key) => coRoster.find((co) => co.key === key) ?? []),
  }));
