/**
 * The opponents a match may seat, as a screen shows them.
 *
 * The roster itself is the engine's: `aiProfiles()` in the match wasm names
 * every profile, its tier and how it plays. This module is that roster written
 * out in plain TypeScript so a screen, a zod schema and a check constraint can
 * all read it without loading a wasm module to draw a menu.
 *
 * `ai_profiles.test.ts` holds the two to each other. Adding or retuning a
 * profile is a change in the engine first and here second, and the test is
 * what says so.
 */

import { aiProfileIds, type AiProfileId } from "./schemas.ts";

/** How hard an opponent is, as a player reads it. */
export type AiTier = "easy" | "medium" | "hard";

export interface AiProfileDisplay {
  id: AiProfileId;
  tier: AiTier;
  /** The tier's name. What a picker shows. */
  label: string;
  /** One line on how this opponent plays. */
  blurb: string;
}

export const aiProfileDisplays: readonly AiProfileDisplay[] = [
  {
    id: "ai-easy-v2",
    tier: "easy",
    label: "Easy",
    blurb: "Scores one order at a time. In fog, values positions hidden from enemy sight.",
  },
  {
    id: "ai-medium-v2",
    tier: "medium",
    label: "Medium",
    blurb: "Plans its whole turn, and moves its units the way strong human players do.",
  },
  {
    id: "ai-hard-v5",
    tier: "hard",
    label: "Hard",
    blurb:
      "Plays its best plans a few turns ahead before it moves, fights for its headquarters, and moves like strong human players.",
  },
];

const displayById = new Map(aiProfileDisplays.map((profile) => [profile.id, profile]));

/** The opponent with this identifier, or null when no profile has it. */
export function aiProfileDisplay(id: string | null | undefined): AiProfileDisplay | null {
  return id === null || id === undefined ? null : (displayById.get(id as AiProfileId) ?? null);
}

/**
 * What a seat the server plays is called.
 *
 * It stands where a person's name stands, so it reads like one rather than
 * like a setting.
 */
export function aiSeatName(id: string): string {
  const label = aiProfileDisplay(id)?.label;
  return label ? `${label} CPU` : "CPU";
}

/** The default opponent a host is offered. */
export const DEFAULT_AI_PROFILE_ID: AiProfileId = "ai-medium-v2";

/** Every identifier, in the order a picker offers them. */
export const orderedAiProfileIds: readonly AiProfileId[] = aiProfileIds;
