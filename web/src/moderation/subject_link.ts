/**
 * What a moderator pasted into the console's lookup: a link to a profile, a
 * map or a match, or text to look a player up by.
 *
 * Only the path is read, so a link from any copy of the site works. A path
 * this does not know, such as `/maps/new`, is looked up as text like anything
 * else.
 */
export type PastedSubject =
  | { kind: "player"; id: string }
  | { kind: "map"; id: string }
  | { kind: "match"; id: string }
  | { kind: "text"; text: string };

import { MODERATION_PLAYER_QUERY_MAX_LENGTH } from "./schemas.ts";

const ROUTES = [
  { kind: "player", pattern: /^\/players\/([^/]+)\/?$/ },
  { kind: "map", pattern: /^\/maps\/([^/]+)(?:\/edit)?\/?$/ },
  { kind: "match", pattern: /^\/matches\/([^/]+)\/?$/ },
] as const;

/** Paths that sit where an id would and name a page, not a subject. */
const NOT_IDS = new Set(["new"]);

export function parsePastedSubject(input: string): PastedSubject {
  const text = input.trim();
  const path = linkPath(text);
  if (path !== null) {
    for (const { kind, pattern } of ROUTES) {
      const match = pattern.exec(path);
      const id = match ? safeDecode(match[1]!) : null;
      if (id !== null && !NOT_IDS.has(id)) return { kind, id };
    }
  }
  return { kind: "text", text };
}

/** The path of a link, with or without its scheme, or null for plain text. */
function linkPath(text: string): string | null {
  if (/\s/.test(text)) return null;
  if (text.startsWith("/")) return parsePath(`https://site.invalid${text}`);
  if (/^https?:\/\//i.test(text)) return parsePath(text);
  // A link pasted without its scheme: a host, then a path.
  if (/^[a-z0-9.-]+\.[a-z]{2,}(?::\d+)?\//i.test(text) || /^localhost(?::\d+)?\//i.test(text)) {
    return parsePath(`https://${text}`);
  }
  return null;
}

function parsePath(url: string): string | null {
  try {
    return new URL(url).pathname;
  } catch {
    return null;
  }
}

function safeDecode(segment: string): string | null {
  try {
    return decodeURIComponent(segment);
  } catch {
    return null;
  }
}

/**
 * What the console's lookup does with what was typed or pasted: a link is
 * read whole and followed, and text is searched up to the search's limit.
 */
export function parseLookup(input: string): PastedSubject {
  const subject = parsePastedSubject(input);
  return subject.kind === "text"
    ? { kind: "text", text: subject.text.slice(0, MODERATION_PLAYER_QUERY_MAX_LENGTH).trim() }
    : subject;
}
