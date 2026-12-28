import { useCallback, useState } from "react";

type Politeness = "polite" | "assertive";

/** How long the words stay, for a reader that looks for them late. */
const CLEAR_MS = 2000;

const regions = new Map<Politeness, HTMLElement>();
const waiting = { polite: new Map<symbol, string>(), assertive: new Map<symbol, string>() };
const clears: Partial<Record<Politeness, number>> = {};

/**
 * Says words to a screen reader. What several speakers say in one frame is said
 * together; a speaker's newer words take the place of its own still waiting, as
 * they do for as long as the tab is hidden.
 */
export function useAnnounce(politeness: Politeness = "polite"): (message: string) => void {
  const [speaker] = useState(() => Symbol("speaker"));
  return useCallback((message) => announce(speaker, message, politeness), [speaker, politeness]);
}

function announce(speaker: symbol, message: string, politeness: Politeness): void {
  const words = waiting[politeness];
  const isAsked = words.size > 0;
  // Taken out first, so the newest words come last.
  words.delete(speaker);
  words.set(speaker, message);
  if (isAsked) return;

  const region = regionFor(politeness);
  // Emptied first, so the same words twice are two changes.
  region.textContent = "";
  window.clearTimeout(clears[politeness]);
  requestAnimationFrame(() => {
    region.textContent = [...new Set(words.values())].join(" ");
    words.clear();
    clears[politeness] = window.setTimeout(() => (region.textContent = ""), CLEAR_MS);
  });
}

/** The regions stand outside the page, where an open dialog leaves them heard. */
function regionFor(politeness: Politeness): HTMLElement {
  let region = regions.get(politeness);
  if (!region) {
    region = document.createElement("div");
    region.setAttribute("aria-live", politeness);
    region.setAttribute("aria-atomic", "true");
    region.style.cssText =
      "position:absolute;top:0;width:1px;height:1px;overflow:hidden;clip-path:inset(50%);white-space:nowrap";
    regions.set(politeness, region);
  }
  if (!region.isConnected) document.body.appendChild(region);
  return region;
}
