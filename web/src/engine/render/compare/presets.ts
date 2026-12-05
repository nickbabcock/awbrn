/** The ways the compare view lays Bevy's canvas and Pixi's out, and what it says of them. */
import type { ParityCaptureOptions } from "../parity/capture.ts";
import type { ParityReport, ParityStats } from "../parity/schedule.ts";

export type ComparePreset = "side" | "wipe" | "difference" | "heatmap";

export const COMPARE_PRESETS: readonly { preset: ComparePreset; label: string }[] = [
  { preset: "side", label: "Side by side" },
  { preset: "wipe", label: "Wipe" },
  { preset: "difference", label: "Difference" },
  { preset: "heatmap", label: "Heatmap" },
];

/** What the view asks of the game about how the two frames compare. */
export interface CompareParity {
  parity(): Promise<{ latest: ParityReport | null; stats: ParityStats } | null>;
  captureParity(options?: ParityCaptureOptions, drawWhenPaused?: boolean): Promise<ParityReport>;
}

/** The preset stored, or side by side. */
export function parseComparePreset(value: string | null | undefined): ComparePreset {
  return COMPARE_PRESETS.find(({ preset }) => preset === value)?.preset ?? "side";
}

/** A line saying how the last compared frame and those before it went. */
export function describeParity(latest: ParityReport | null, stats: ParityStats | null): string {
  if (!latest) return "No frame compared yet";
  const { frame, differing, maxDelta, tolerance } = latest;
  const line = `Frame ${frame}: ${differing} px over ±${tolerance}, max Δ ${maxDelta}`;
  return stats ? `${line} · ${stats.over} of ${stats.checked} frames over` : line;
}
