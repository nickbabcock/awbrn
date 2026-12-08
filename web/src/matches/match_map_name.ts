/**
 * The map name a match's page shows.
 *
 * The catalog entry is read now, and the server masks a hidden map's name in
 * it. The board's own copy was stored when the match started, so it keeps
 * whatever name the map had then, and is used only until the entry loads.
 */
export function matchMapName(
  catalogEntry: { name: string } | null | undefined,
  boardMap: { metadata: { name: string } } | null | undefined,
): string | null {
  return catalogEntry?.name ?? boardMap?.metadata.name ?? null;
}
