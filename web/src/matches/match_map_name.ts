/**
 * The map name a match's page shows.
 *
 * The catalog entry is read now, and the server masks a hidden map's name in
 * it. The board's own copy was stored when the match started, so it keeps
 * whatever name the map had then. It is used only once the catalog has
 * answered that it has no entry for the map, never while the entry is still
 * loading or failed to load, when the map may have been hidden since.
 */
export function matchMapName(
  catalogEntry: { name: string } | null | undefined,
  boardMap: { metadata: { name: string } } | null | undefined,
): string | null {
  if (catalogEntry === undefined) return null;
  return catalogEntry?.name ?? boardMap?.metadata.name ?? null;
}
