const KEY = "awbrn.lessons";

/** The lessons won in this browser, or null before the first visit. */
export function readTaken(): string[] | null {
  try {
    const stored: unknown = JSON.parse(window.localStorage.getItem(KEY) ?? "null");
    return Array.isArray(stored) ? stored.filter((id) => typeof id === "string") : null;
  } catch {
    return null;
  }
}

/** Adds to what is stored now, which another tab may have added to, and returns it. */
export function store(won: readonly string[]): string[] {
  const taken = [...new Set([...(readTaken() ?? []), ...won])];
  try {
    window.localStorage.setItem(KEY, JSON.stringify(taken));
  } catch {
    // Without storage the page only forgets.
  }
  return taken;
}
