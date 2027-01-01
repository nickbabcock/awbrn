/**
 * Whether the board's units, buildings and weather move while nothing happens
 * on it: the viewer's own choice, kept on this device, or else what the
 * device's motion setting says.
 */
import { create } from "zustand";
import { useMediaQuery } from "#/ui/useMediaQuery.ts";

const STORAGE_KEY = "awbrn.board.animations";

export const REDUCED_MOTION = "(prefers-reduced-motion: reduce)";

function storedChoice(): boolean | null {
  try {
    const stored = window.localStorage.getItem(STORAGE_KEY);
    return stored === null ? null : stored === "on";
  } catch {
    // No page, or one that may keep nothing: follow the device.
    return null;
  }
}

/** The choice made here, or null while none is. */
export const useAnimationsChoice = create<{ choice: boolean | null }>(() => ({
  choice: storedChoice(),
}));

export function chooseAnimations(choice: boolean): void {
  useAnimationsChoice.setState({ choice });
  try {
    window.localStorage.setItem(STORAGE_KEY, choice ? "on" : "off");
  } catch {
    // Nothing to remember it in; it holds for this page.
  }
}

/** Whether the board animates, on a device that asks for less motion or not. */
export function boardAnimates(isMotionReduced: boolean): boolean {
  return useAnimationsChoice.getState().choice ?? !isMotionReduced;
}

/** {@link boardAnimates}, for a control that shows it. */
export function useBoardAnimates(): boolean {
  const isMotionReduced = useMediaQuery(REDUCED_MOTION);
  return useAnimationsChoice((state) => state.choice) ?? !isMotionReduced;
}
