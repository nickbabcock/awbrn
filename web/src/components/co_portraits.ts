import coPortraitAtlas from "../../../assets/data/co_portraits.json";
import coPortraitSheetUrl from "../../../assets/textures/co_portraits.png?url";
import { DEFAULT_CO_PORTRAIT_KEY } from "#/co_roster.ts";

const portraits = coPortraitAtlas.portraits.map((portrait) => ({
  ...portrait,
  sheetUrl: coPortraitSheetUrl,
  sheetWidth: coPortraitAtlas.size.width,
  sheetHeight: coPortraitAtlas.size.height,
}));

export type CoPortraitEntry = (typeof portraits)[number];

const byKey = new Map(portraits.map((portrait) => [portrait.key, portrait]));
const byAwbwId = new Map(portraits.map((portrait) => [portrait.awbwId, portrait]));

/** A commander's portrait, or null for no commander, or one this build does not know. */
export function getCoPortrait(coKey: string | null | undefined): CoPortraitEntry | null {
  if (!coKey || coKey === DEFAULT_CO_PORTRAIT_KEY) return null;
  return byKey.get(coKey) ?? null;
}

/** The portrait with this AWBW id, or the "no CO" entry when no commander has it. */
export function getCoPortraitByAwbwId(awbwId: number | null | undefined): CoPortraitEntry | null {
  return byAwbwId.get(awbwId ?? -1) ?? byKey.get(DEFAULT_CO_PORTRAIT_KEY) ?? null;
}
