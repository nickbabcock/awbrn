import { Heading } from "@astryxdesign/core/Heading";
import { Icon } from "@astryxdesign/core/Icon";
import { HStack, Stack, VStack } from "@astryxdesign/core/Stack";
import { VisuallyHidden } from "@astryxdesign/core/VisuallyHidden";
import {
  useInfiniteQuery,
  useQuery,
  useSuspenseInfiniteQuery,
  useSuspenseQuery,
} from "@tanstack/react-query";
import * as stylex from "@stylexjs/stylex";
import { Link } from "@tanstack/react-router";
import { useMemo, type ReactNode } from "react";
import { useAppSession } from "#/auth/useAppSession.ts";
import { getCoById } from "#/co_roster.ts";
import { CoArt } from "#/components/CoArt.tsx";
import { CpuProblem, useChallenge } from "#/home/Challenge.tsx";
import { duelMaps } from "#/home/home_maps.ts";
import { Landing } from "#/home/Landing.tsx";
import { rankedMapsQueryOptions } from "#/home/ranked_maps.ts";
import { useCpuMatch } from "#/home/useCpuMatch.ts";
import { mapCatalogEntryQueryOptions } from "#/maps/maps.queries.ts";
import type { MapCatalogEntry } from "#/maps/schemas.ts";
import { DEFAULT_AI_PROFILE_ID } from "#/matches/ai_profiles.ts";
import { matchesBrowseQueryOptions, myMatchesQueryOptions } from "#/matches/matches.queries.ts";
import type { MatchBrowseSummary } from "#/matches/schemas.ts";
import { MatchBout, MatchClock, Others, Seats } from "#/play/Bout.tsx";
import { FrontLine } from "#/play/FrontLine.tsx";
import { MatchThumb } from "#/play/MatchThumb.tsx";
import { MatchTitle } from "#/play/MatchTitle.tsx";
import { matchKeyLabel, orderMatchRows, type MatchRowData } from "#/play/match_rows.ts";
import { openingCoId, FIRST_CO_ID } from "#/play/opening_co.ts";
import { clockTerms } from "#/play/terms.ts";
import { useListNow, useRankedMatches } from "#/play/useRankedMatches.ts";
import { HIDDEN_ARMY, useTable } from "#/play/useTable.ts";
import { awbrnVars } from "#/themes/awbrnTokens.stylex.ts";
import { RouterButton } from "#/ui/astryx-links.tsx";
import { Button } from "#/ui/Button.tsx";
import { factionColorVar } from "#/ui/faction_colors.ts";
import { IconNext } from "#/ui/icons.tsx";
import { pageLayout } from "#/ui/pageLayout.stylex.ts";
import { quietKey } from "#/ui/quietKey.ts";

/** How many lobbies stand beside the player's matches. */
const LOBBY_COUNT = 2;
/** How many tiles home shows; My games has them all. */
const TILE_COUNT = 8;
/** The side stands fourth: the end of the first row on a desktop. */
const SIDE_AT = 3;

const NO_BANS: ReadonlySet<number> = new Set<number>();

export function HomePage() {
  return useAppSession() ? <PlayerHome /> : <Landing />;
}

/** The match that waits on the player longest leads; the rest, and what else to play, stand under it. */
function PlayerHome() {
  const { data } = useSuspenseQuery(myMatchesQueryOptions());
  const { data: browse } = useSuspenseInfiniteQuery(matchesBrowseQueryOptions());
  const { data: catalog } = useInfiniteQuery(rankedMapsQueryOptions());
  const { confirmDeadlines, rankedMaps } = useRankedMatches(true);
  const maps = useMemo(
    () => duelMaps(catalog?.pages.flatMap((page) => page.maps) ?? []),
    [catalog],
  );
  const rows = useMemo(
    () => orderMatchRows(data.matches, confirmDeadlines, rankedMaps),
    [confirmDeadlines, data.matches, rankedMaps],
  );
  // A lobby the player already sits in is one of their matches.
  const lobbies = useMemo(() => {
    const mine = new Set(data.matches.map((match) => match.matchId));
    return browse.pages
      .flatMap((page) => page.matches)
      .filter((lobby) => !mine.has(lobby.matchId))
      .slice(0, LOBBY_COUNT);
  }, [browse, data.matches]);
  const now = useListNow(rows.map((row) => row.deadlineAt));

  const lead = rows[0]?.isOwed ? rows[0] : null;
  if (lead) {
    const coId = openingCoId(data.matches, NO_BANS, "") ?? FIRST_CO_ID;
    return (
      <VStack gap={0}>
        <LeadMatch now={now} row={lead} />
        <Under
          now={now}
          rows={rows.slice(1)}
          side={
            <VStack gap={0} xstyle={[styles.side, rows.length === 1 && styles.sideAlone]}>
              {maps[0] ? <CpuCard coId={coId} map={maps[0]} /> : null}
              <Lobbies lobbies={lobbies} />
            </VStack>
          }
        />
        <More />
      </VStack>
    );
  }
  return maps.length > 0 ? (
    <IdleHome lobbies={lobbies} maps={maps} now={now} rows={rows} />
  ) : (
    <VStack gap={0}>
      <VisuallyHidden>
        <Heading level={1}>Play</Heading>
      </VisuallyHidden>
      <Under
        now={now}
        rows={rows}
        side={
          <VStack gap={0} xstyle={styles.side}>
            <RankedCard army={null} />
            <Lobbies lobbies={lobbies} />
          </VStack>
        }
      />
      <More />
    </VStack>
  );
}

function LeadMatch({ now, row }: { now: number; row: MatchRowData }) {
  const { match } = row;
  const table = useTable(match, { readsLobby: true });
  // The far side of a lobby stands open until somebody takes it.
  const isLobby = match.phase === "lobby" || match.phase === "draft";
  const { data: map } = useQuery(mapCatalogEntryQueryOptions(match.mapId, match.mapRevision));
  return (
    <FrontLine
      call={
        <HStack xstyle={styles.call}>
          <MatchClock now={now} row={row} size="stage" />
          <Heading level={2} xstyle={styles.callTitle}>
            <MatchTitle isRanked={row.isRanked} mapName={row.mapName} match={match} />
          </Heading>
          <RouterButton
            data-go=""
            label={matchKeyLabel(row)}
            params={{ matchId: match.matchId }}
            size="lg"
            to="/matches/$matchId"
            variant="primary"
            xstyle={styles.go}
          />
        </HStack>
      }
      far={
        table.far
          ? { ...table.far, under: <Others armies={table.others} /> }
          : isLobby
            ? HIDDEN_ARMY
            : undefined
      }
      map={map ?? null}
      near={table.near}
      title={
        match.phase === "active"
          ? "Your turn"
          : match.phase === "pending"
            ? "You are paired"
            : "Get ready"
      }
    />
  );
}

function IdleHome({
  lobbies,
  maps,
  now,
  rows,
}: {
  lobbies: MatchBrowseSummary[];
  maps: MapCatalogEntry[];
  now: number;
  rows: MatchRowData[];
}) {
  const challenge = useChallenge(maps);
  return (
    <VStack gap={0}>
      {challenge.stage}
      <Stack xstyle={styles.idle}>
        {challenge.roster}
        <VStack gap={0} xstyle={styles.side}>
          <RankedCard army={challenge.army} />
          <Lobbies lobbies={lobbies} />
        </VStack>
      </Stack>
      {rows.length > 0 ? <Under now={now} rows={rows} side={null} /> : null}
      <More />
    </VStack>
  );
}

function Under({ now, rows, side }: { now: number; rows: MatchRowData[]; side: ReactNode }) {
  const shown = rows.slice(0, TILE_COUNT);
  const tiles = shown.map((row, index) => (
    <MatchBout isAboveFold={index < SIDE_AT} key={row.match.matchId} now={now} row={row} />
  ));
  return (
    <section aria-label="More to play" {...stylex.props(styles.under)}>
      {tiles.slice(0, SIDE_AT)}
      {side}
      {tiles.slice(SIDE_AT)}
      {rows.length > shown.length ? (
        <RouterButton
          label="All games"
          to="/my/matches"
          variant="secondary"
          xstyle={[quietKey.outline, styles.all]}
        />
      ) : null}
    </section>
  );
}

function CpuCard({ coId, map }: { coId: number; map: MapCatalogEntry }) {
  const match = useCpuMatch({ coId, map, tier: DEFAULT_AI_PROFILE_ID });
  return (
    <ArmyCard
      army={match.playerFaction}
      coKey={getCoById(coId)?.key}
      note={map.name}
      title="Play the CPU"
    >
      <Button
        clickAction={match.start}
        isDisabled={match.isKeyDisabled}
        isLoading={match.isStarting}
        label="Start now"
        xstyle={[quietKey.ink, styles.cardKey]}
      />
      <CpuProblem match={match} />
    </ArmyCard>
  );
}

function RankedCard({ army }: { army: string | null }) {
  return (
    <ArmyCard army={army} title="Ranked">
      <RouterButton label="Find an opponent" to="/ranked" xstyle={[quietKey.ink, styles.cardKey]} />
    </ArmyCard>
  );
}

function ArmyCard({
  army,
  children,
  coKey,
  note,
  title,
}: {
  army: string | null;
  children: ReactNode;
  coKey?: string;
  note?: string;
  title: string;
}) {
  return (
    <VStack
      xstyle={[
        styles.card,
        army
          ? styles.cardGround(factionColorVar(army, "accent"), factionColorVar(army, "on"))
          : styles.cardGround(awbrnVars.ink200, awbrnVars.ink900),
      ]}
    >
      {coKey ? (
        <Stack aria-hidden="true" as="span" xstyle={styles.cardArt}>
          <CoArt coKey={coKey} facing="left" x="0px" y={24} />
        </Stack>
      ) : null}
      <VStack gap={1} xstyle={styles.cardWords}>
        <Heading level={2} xstyle={styles.cardTitle}>
          {title}
        </Heading>
        {note ? <span {...stylex.props(styles.cardNote)}>{note}</span> : null}
      </VStack>
      {children}
    </VStack>
  );
}

function Lobbies({ lobbies }: { lobbies: MatchBrowseSummary[] }) {
  return (
    <VStack gap={0} xstyle={styles.lobbies}>
      {lobbies.map((lobby) => (
        <HStack align="center" gap={3} key={lobby.matchId} xstyle={styles.lobby}>
          <MatchThumb isEager mapId={lobby.mapId} revision={lobby.mapRevision} size={48} />
          <VStack gap={1} xstyle={styles.lobbyWords}>
            <Heading level={3} xstyle={styles.lobbyName}>
              {lobby.name}
            </Heading>
            <HStack align="center" as="span" gap={2} xstyle={styles.lobbyTerms}>
              <Seats taken={lobby.participantCount} total={lobby.maxPlayers} />
              {clockTerms(lobby.settings.clock)}
            </HStack>
          </VStack>
          <RouterButton
            label="Join"
            params={{ matchId: lobby.matchId }}
            to="/matches/$matchId"
            variant="secondary"
            xstyle={[quietKey.outline, styles.lobbyKey]}
          />
        </HStack>
      ))}
      <Link to="/matches" {...stylex.props(styles.lobby, styles.allLobbies)}>
        Open lobbies
        <Icon icon={IconNext} />
      </Link>
    </VStack>
  );
}

/** What a phone's tab bar has no room for. */
function More() {
  return (
    <nav aria-label="More" {...stylex.props(styles.more)}>
      <Link to="/matches/new" {...stylex.props(styles.moreKey)}>
        New match
      </Link>
      <Link to="/planner" {...stylex.props(styles.moreKey)}>
        Plan a turn
      </Link>
    </nav>
  );
}

const styles = stylex.create({
  call: {
    display: "grid",
    gridTemplateColumns: {
      default: "auto minmax(0, 1fr) auto",
      [pageLayout.uprightPhoneMedia]: "auto minmax(0, 1fr)",
    },
    alignItems: "center",
    gap: { default: "22px", [pageLayout.phoneMedia]: "12px 16px" },
  },
  callTitle: {
    display: "-webkit-box",
    overflow: "hidden",
    color: "inherit",
    fontSize: "18px",
    fontStretch: "105%",
    fontWeight: 900,
    letterSpacing: 0,
    lineHeight: 1.25,
    overflowWrap: "anywhere",
    WebkitBoxOrient: "vertical",
    WebkitLineClamp: 3,
  },
  go: {
    gridColumn: { default: "3", [pageLayout.uprightPhoneMedia]: "1 / -1" },
    minBlockSize: { default: "78px", [pageLayout.phoneMedia]: "58px" },
    paddingInline: "28px",
    // "Pick commander" takes two lines, and leaves the match its name.
    inlineSize: { default: "min-content", [pageLayout.phoneMedia]: "auto" },
    fontSize: "23px",
    lineHeight: 1.1,
    whiteSpace: { default: "normal", [pageLayout.phoneMedia]: "nowrap" },
  },
  under: {
    display: "grid",
    gridTemplateColumns: {
      default: "repeat(auto-fit, minmax(340px, 1fr))",
      [pageLayout.phoneMedia]: "minmax(0, 1fr)",
    },
    gap: "3px",
    paddingBlockStart: { default: 0, [pageLayout.phoneMedia]: "3px" },
  },
  all: {
    alignSelf: "center",
    justifySelf: "center",
    marginBlock: "24px",
  },
  idle: {
    display: "grid",
    gridTemplateColumns: {
      default: "minmax(0, 1fr) 366px",
      [pageLayout.belowRailMedia]: "minmax(0, 1fr)",
    },
    gap: "3px",
    paddingBlockEnd: "3px",
  },
  side: {
    display: "flex",
    gap: "3px",
    minInlineSize: 0,
  },
  // With no other match beside it, the card and the lobbies share the row.
  sideAlone: {
    display: { default: "grid", [pageLayout.phoneMedia]: "flex" },
    gridTemplateColumns: "repeat(2, minmax(0, 1fr))",
  },
  card: {
    position: "relative",
    flexGrow: 1,
    alignItems: "flex-start",
    justifyContent: "space-between",
    gap: "14px",
    minBlockSize: { default: "170px", [pageLayout.phoneMedia]: 0 },
    overflow: "hidden",
    padding: "14px 16px 16px",
  },
  cardGround: (backgroundColor: string, color: string) => ({ backgroundColor, color }),
  cardArt: {
    position: "absolute",
    insetInlineEnd: "72px",
    insetBlockStart: 0,
    inlineSize: 0,
    blockSize: 0,
  },
  cardWords: {
    position: "relative",
  },
  cardTitle: {
    color: "inherit",
    fontSize: "26px",
    fontWeight: 900,
    lineHeight: 1.05,
  },
  cardNote: {
    maxInlineSize: "20ch",
    fontSize: awbrnVars.text14_5,
    fontWeight: 650,
  },
  cardKey: {
    position: "relative",
  },
  lobbies: {
    gap: "3px",
  },
  lobby: {
    boxSizing: "border-box",
    minBlockSize: "68px",
    paddingBlock: "10px",
    paddingInline: "16px",
    backgroundColor: awbrnVars.ink800,
    color: awbrnVars.textOnInkStrong,
  },
  lobbyWords: {
    flexGrow: 1,
    minInlineSize: 0,
  },
  lobbyKey: {
    flexShrink: 0,
  },
  lobbyName: {
    overflow: "hidden",
    color: "inherit",
    fontSize: awbrnVars.text15_5,
    fontStretch: "100%",
    fontWeight: 800,
    letterSpacing: 0,
    textOverflow: "ellipsis",
    whiteSpace: "nowrap",
  },
  lobbyTerms: {
    color: awbrnVars.textOnInk,
    fontSize: awbrnVars.text13_5,
    fontWeight: 550,
  },
  allLobbies: {
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    flexGrow: 1,
    minBlockSize: "48px",
    fontSize: awbrnVars.text15,
    fontWeight: 800,
    textDecoration: "none",
    backgroundColor: {
      default: awbrnVars.ink800,
      ":hover": { default: null, [pageLayout.hoverMedia]: awbrnVars.ink700 },
      ":active": awbrnVars.ink700,
    },
  },
  more: {
    display: { default: "none", [pageLayout.belowRailMedia]: "grid" },
    gridTemplateColumns: "1fr 1fr",
    gap: "8px",
    padding: "18px 16px 0",
  },
  moreKey: {
    display: "flex",
    alignItems: "center",
    minBlockSize: "48px",
    paddingInline: "14px",
    backgroundColor: awbrnVars.ink800,
    color: awbrnVars.textOnInkStrong,
    fontWeight: 800,
    textDecoration: "none",
  },
});
