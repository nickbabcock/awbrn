import {
  IconChallenge,
  IconGames,
  IconLearn,
  IconMap,
  IconPlay,
  IconPlus,
  IconReplay,
  IconRoute,
  type DrawnIcon,
} from "#/ui/icons.tsx";

/**
 * The top bar, the tab bar and the page head all read this one table, so the
 * lit section and the lit tab can never disagree about where the player is.
 */

export interface SitePage {
  to: string;
  label: string;
  matches: (pathname: string) => boolean;
}

export interface SiteSection {
  id: "play" | "lobbies" | "mine" | "ranked" | "new" | "maps" | "replay" | "learn" | "plan";
  label: string;
  icon: DrawnIcon;
  /** Left out where the section is shown to only one of a player and a visitor. */
  audience?: "player" | "visitor";
  /** Left off the phone's tab bar, and off a narrow top bar. */
  isMinor?: boolean;
  to: string;
  pages: SitePage[];
}

const exactly =
  (...paths: string[]) =>
  (pathname: string) =>
    paths.includes(pathname.replace(/\/$/, "") || "/");

/** Lobbies and the match a player joined from one. */
const isTable = (pathname: string) =>
  /^\/matches(\/[^/]+)?\/?$/.test(pathname) && !exactly("/matches/new")(pathname);

const page = (to: string, label: string, matches = exactly(to)): SitePage => ({
  to,
  label,
  matches,
});

export const SITE_SECTIONS: readonly SiteSection[] = [
  {
    id: "play",
    label: "Play",
    icon: IconPlay,
    audience: "player",
    to: "/",
    pages: [page("/", "Play", (pathname) => exactly("/")(pathname) || isTable(pathname))],
  },
  {
    id: "lobbies",
    label: "Lobbies",
    icon: IconPlay,
    audience: "visitor",
    to: "/matches",
    pages: [page("/matches", "Lobbies", isTable)],
  },
  {
    id: "mine",
    label: "My games",
    icon: IconGames,
    audience: "player",
    to: "/my/matches",
    pages: [page("/my/matches", "Ongoing"), page("/my/history", "History")],
  },
  {
    id: "ranked",
    label: "Ranked",
    icon: IconChallenge,
    audience: "player",
    to: "/ranked",
    pages: [page("/ranked", "Ranked")],
  },
  {
    id: "new",
    label: "New match",
    icon: IconPlus,
    audience: "player",
    isMinor: true,
    to: "/matches/new",
    pages: [page("/matches/new", "New match")],
  },
  {
    id: "maps",
    label: "Maps",
    icon: IconMap,
    to: "/maps",
    pages: [page("/maps", "Maps", (pathname) => pathname.startsWith("/maps"))],
  },
  {
    id: "replay",
    label: "Replays",
    icon: IconReplay,
    to: "/replay",
    pages: [page("/replay", "Replays")],
  },
  {
    id: "learn",
    label: "Learn to play",
    icon: IconLearn,
    isMinor: true,
    to: "/learn",
    pages: [page("/learn", "Learn to play")],
  },
  {
    id: "plan",
    label: "Plan a turn",
    icon: IconRoute,
    isMinor: true,
    to: "/planner",
    pages: [page("/planner", "Plan a turn")],
  },
];

/** The sections this viewer is shown, in order. */
export function sectionsFor(isSignedIn: boolean): SiteSection[] {
  const other = isSignedIn ? "visitor" : "player";
  return SITE_SECTIONS.filter((section) => section.audience !== other);
}

export function sectionForPath(pathname: string, isSignedIn: boolean): SiteSection | null {
  return (
    sectionsFor(isSignedIn).find((section) => section.pages.some((at) => at.matches(pathname))) ??
    null
  );
}
