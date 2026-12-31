import { useQuery, useSuspenseInfiniteQuery, useSuspenseQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useMemo, type ReactNode } from "react";
import { useAppSession } from "#/auth/useAppSession.ts";
import { getCoById } from "#/co_roster.ts";
import { CoArt } from "#/components/CoArt.tsx";
import { Challenge, CpuProblem } from "#/home/Challenge.tsx";
import { Landing } from "#/home/Landing.tsx";
import { useDuelMaps } from "#/home/ranked_maps.ts";
import { useCpuMatch } from "#/home/useCpuMatch.ts";
import { mapCatalogEntryQueryOptions } from "#/maps/maps.queries.ts";
import type { MapCatalogEntry } from "#/maps/schemas.ts";
import { DEFAULT_AI_PROFILE_ID } from "#/matches/ai_profiles.ts";
import { matchesBrowseQueryOptions, myMatchesQueryOptions } from "#/matches/matches.queries.ts";
import type { MatchBrowseSummary } from "#/matches/schemas.ts";
import { MatchBout, MatchClock, Others, Seats } from "#/play/Bout.tsx";
import { FrontLine } from "#/play/FrontLine.tsx";
import { MatchThumb } from "#/play/MatchThumb.tsx";
import { matchKeyLabel, orderMatchRows, rowTitle, type MatchRowData } from "#/play/match_rows.ts";
import { openingCoId, FIRST_CO_ID } from "#/play/opening_co.ts";
import { HOME_LOBBY_COUNT } from "#/play/prefetch_rows.ts";
import { clockTerms } from "#/play/terms.ts";
import { useRankedMatches } from "#/play/useRankedMatches.ts";
import { HIDDEN_ARMY, useTable } from "#/play/useTable.ts";
import { RouterButton } from "#/ui/links.tsx";
import { Button } from "#/ui/Button.tsx";
import { IconNext } from "#/ui/icons.tsx";
import { quietKey } from "#/ui/quietKey.ts";
import { useListNow } from "#/utils/usePageNow.ts";
import { css } from "#styled/css";
import { Stack, VisuallyHidden } from "#styled/jsx";

/** How many tiles home shows; My games has them all. */
const TILE_COUNT = 8;
/** The side stands fourth: the end of the first row on a desktop. */
const SIDE_AT = 3;

export function HomePage() {
  return useAppSession() ? <PlayerHome /> : <Landing />;
}

/** The match that waits on the player longest leads; the rest, and what else to play, stand under it. */
function PlayerHome() {
  const { data } = useSuspenseQuery(myMatchesQueryOptions());
  const { data: browse } = useSuspenseInfiniteQuery(matchesBrowseQueryOptions());
  const maps = useDuelMaps();
  const ranked = useRankedMatches();
  const rows = useMemo(() => orderMatchRows(data.matches, ranked), [data.matches, ranked]);
  // A lobby the player already sits in is one of their matches.
  const lobbies = useMemo(() => {
    const mine = new Set(data.matches.map((match) => match.matchId));
    return browse.pages
      .flatMap((page) => page.matches)
      .filter((lobby) => !mine.has(lobby.matchId))
      .slice(0, HOME_LOBBY_COUNT);
  }, [browse, data.matches]);
  const now = useListNow(rows.map((row) => row.deadlineAt));

  const lead = rows[0]?.isOwed ? rows[0] : null;
  if (lead) {
    const coId = openingCoId(data.matches) ?? FIRST_CO_ID;
    return (
      <Stack gap="0">
        <LeadMatch now={now} row={lead} />
        <Under
          now={now}
          rows={rows.slice(1)}
          side={
            <div
              className={css(
                { display: "flex", flexDirection: "column", gap: "0" },
                styles.side,
                rows.length === 1 && styles.sideAlone,
              )}
            >
              {maps[0] ? <CpuCard coId={coId} map={maps[0]} /> : null}
              <Lobbies lobbies={lobbies} />
            </div>
          }
        />
        <More />
      </Stack>
    );
  }
  return maps.length > 0 ? (
    <Stack gap="0">
      <Challenge
        maps={maps}
        side={(army) => (
          <div className={css({ display: "flex", flexDirection: "column", gap: "0" }, styles.side)}>
            <RankedCard army={army} />
            <Lobbies lobbies={lobbies} />
          </div>
        )}
      />
      {rows.length > 0 ? <Under now={now} rows={rows} side={null} /> : null}
      <More />
    </Stack>
  ) : (
    <Stack gap="0">
      <VisuallyHidden>
        <h1>Play</h1>
      </VisuallyHidden>
      <Under
        now={now}
        rows={rows}
        side={
          <div className={css({ display: "flex", flexDirection: "column", gap: "0" }, styles.side)}>
            <RankedCard army={null} />
            <Lobbies lobbies={lobbies} />
          </div>
        }
      />
      <More />
    </Stack>
  );
}

function LeadMatch({ now, row }: { now: number; row: MatchRowData }) {
  const { match } = row;
  const table = useTable(match, { readsLobby: true });
  // The far side of a lobby stands open until somebody takes it.
  const isLobby = match.phase === "lobby" || match.phase === "draft";
  const isToConfirm = match.phase === "pending";
  const name = (
    <h2 className={css(styles.callTitle, isToConfirm && styles.underTitle)}>{rowTitle(row)}</h2>
  );
  const { data: map } = useQuery(mapCatalogEntryQueryOptions(match.mapId, match.mapRevision));
  return (
    <FrontLine
      call={
        <div className={css(styles.call)}>
          <MatchClock now={now} row={row} size="stage" />
          {isToConfirm ? null : name}
          <RouterButton
            data-go=""
            label={matchKeyLabel(row)}
            params={{ matchId: match.matchId }}
            size="lg"
            to="/matches/$matchId"
            variant="primary"
            css={styles.go}
          />
        </div>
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
      // What the clock is for takes the name's place beside it.
      over={isToConfirm ? name : undefined}
      title={
        match.phase === "active" ? "Your turn" : isToConfirm ? "Ranked match found" : "Get ready"
      }
    />
  );
}

function Under({ now, rows, side }: { now: number; rows: MatchRowData[]; side: ReactNode }) {
  const shown = rows.slice(0, TILE_COUNT);
  const tiles = shown.map((row, index) => (
    <MatchBout isAboveFold={index < SIDE_AT} key={row.match.matchId} now={now} row={row} />
  ));
  return (
    <section aria-label="More to play" className={css(styles.under)}>
      {tiles.slice(0, SIDE_AT)}
      {side}
      {tiles.slice(SIDE_AT)}
      {rows.length > shown.length ? (
        <RouterButton
          label="All games"
          to="/my/matches"
          variant="secondary"
          css={css.raw(quietKey.outline, styles.all)}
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
        css={css.raw(quietKey.ink, styles.cardKey)}
      />
      <CpuProblem match={match} />
    </ArmyCard>
  );
}

function RankedCard({ army }: { army: string | null }) {
  return (
    <ArmyCard army={army} title="Ranked">
      <RouterButton
        label="Find an opponent"
        to="/ranked"
        css={css.raw(quietKey.ink, styles.cardKey)}
      />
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
    <div
      data-army={army}
      className={css(
        styles.card,
        army
          ? { backgroundColor: "army.accent", color: "army.on" }
          : { backgroundColor: "ink.200", color: "ink.900" },
      )}
    >
      {coKey ? (
        <span aria-hidden="true" className={css(styles.cardArt)}>
          <CoArt coKey={coKey} facing="left" x="0px" y={24} />
        </span>
      ) : null}
      <div className={css(styles.cardWords)}>
        <h2 className={css(styles.cardTitle)}>{title}</h2>
        {note ? <span className={css(styles.cardNote)}>{note}</span> : null}
      </div>
      {children}
    </div>
  );
}

function Lobbies({ lobbies }: { lobbies: MatchBrowseSummary[] }) {
  return (
    <div className={css(styles.lobbies)}>
      {lobbies.map((lobby) => (
        <div
          key={lobby.matchId}
          className={css({ display: "flex", alignItems: "center", gap: "3" }, styles.lobby)}
        >
          <MatchThumb isEager mapId={lobby.mapId} revision={lobby.mapRevision} size={48} />
          <div className={css(styles.lobbyWords)}>
            <h3 className={css(styles.lobbyName)}>{lobby.name}</h3>
            <span className={css(styles.lobbyTerms)}>
              <Seats taken={lobby.participantCount} total={lobby.maxPlayers} />
              {clockTerms(lobby.settings.clock)}
            </span>
          </div>
          <RouterButton
            label="Join"
            params={{ matchId: lobby.matchId }}
            to="/matches/$matchId"
            variant="secondary"
            css={css.raw(quietKey.outline, styles.lobbyKey)}
          />
        </div>
      ))}
      <Link to="/matches" className={css(styles.lobby, styles.allLobbies)}>
        Open lobbies
        <IconNext size={20} />
      </Link>
    </div>
  );
}

/** What a phone's tab bar has no room for. */
function More() {
  return (
    <nav aria-label="More" className={css(styles.more)}>
      <Link to="/matches/new" className={css(styles.moreKey)}>
        New match
      </Link>
      <Link to="/learn" className={css(styles.moreKey)}>
        Learn to play
      </Link>
      <Link to="/planner" className={css(styles.moreKey)}>
        Plan a turn
      </Link>
    </nav>
  );
}

const styles = {
  call: css.raw({
    display: "grid",
    gridTemplateColumns: { base: "auto minmax(0, 1fr) auto", _upright: "auto minmax(0, 1fr)" },
    alignItems: "center",
    gap: { base: "[22px]", _phone: "[12px 16px]" },
  }),
  callTitle: css.raw({
    color: "inherit",
    fontSize: "18",
    fontStretch: "105%",
    fontWeight: "900",
    letterSpacing: "0",
    lineHeight: "1.25",
    overflowWrap: "anywhere",
    lineClamp: "3",
  }),
  underTitle: css.raw({ marginBlockStart: "2" }),
  go: css.raw({
    gridColumn: { base: "3", _upright: "1 / -1" },
    minBlockSize: { base: "78px", _phone: "58px" },
    paddingInline: "7",
    // "Pick commander" takes two lines, and leaves the match its name.
    inlineSize: { base: "min-content", _phone: "auto" },
    fontSize: "[23px]",
    lineHeight: "1.1",
    whiteSpace: { base: "normal", _phone: "nowrap" },
  }),
  under: css.raw({
    display: "grid",
    gridTemplateColumns: { base: "repeat(auto-fit, minmax(340px, 1fr))", _phone: "minmax(0, 1fr)" },
    gap: "[3px]",
    paddingBlockStart: { base: "0", _phone: "[3px]" },
  }),
  all: css.raw({ alignSelf: "center", justifySelf: "center", marginBlock: "6" }),
  side: css.raw({ display: "flex", gap: "[3px]", minInlineSize: "0" }),
  // With no other match beside it, the card and the lobbies share the row.
  sideAlone: css.raw({
    display: { base: "grid", _phone: "flex" },
    gridTemplateColumns: "repeat(2, minmax(0, 1fr))",
  }),
  card: css.raw({
    display: "flex",
    flexDirection: "column",
    position: "relative",
    flexGrow: "1",
    alignItems: "flex-start",
    justifyContent: "space-between",
    gap: "3.5",
    minBlockSize: { base: "170px", _phone: "0" },
    overflow: "hidden",
    padding: "[14px 16px 16px]",
  }),

  cardArt: css.raw({
    display: "flex",
    flexDirection: "column",
    position: "absolute",
    insetInlineEnd: "72px",
    insetBlockStart: "0",
    inlineSize: "0",
    blockSize: "0",
  }),
  cardWords: css.raw({ display: "flex", flexDirection: "column", gap: "1", position: "relative" }),
  cardTitle: css.raw({ color: "inherit", fontSize: "26", fontWeight: "900", lineHeight: "1.05" }),
  cardNote: css.raw({ maxInlineSize: "20ch", fontSize: "14.5", fontWeight: "650" }),
  cardKey: css.raw({ position: "relative" }),
  lobbies: css.raw({ display: "flex", flexDirection: "column", gap: "[3px]" }),
  lobby: css.raw({
    boxSizing: "border-box",
    minBlockSize: "68px",
    paddingBlock: "2.5",
    paddingInline: "4",
    backgroundColor: "ink.800",
    color: "text",
  }),
  lobbyWords: css.raw({
    display: "flex",
    flexDirection: "column",
    gap: "1",
    flexGrow: "1",
    minInlineSize: "0",
  }),
  lobbyKey: css.raw({ flexShrink: "0" }),
  lobbyName: css.raw({
    overflow: "hidden",
    color: "inherit",
    fontSize: "15.5",
    fontStretch: "100%",
    fontWeight: "800",
    letterSpacing: "0",
    textOverflow: "ellipsis",
    whiteSpace: "nowrap",
  }),
  lobbyTerms: css.raw({
    display: "flex",
    alignItems: "center",
    gap: "2",
    color: "text.body",
    fontSize: "13.5",
    fontWeight: "550",
  }),
  allLobbies: css.raw({
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    flexGrow: "1",
    minBlockSize: "48px",
    fontSize: "15",
    fontWeight: "800",
    textDecoration: "none",
    backgroundColor: { base: "ink.800", _hover: "ink.700", _active: "ink.700" },
  }),
  more: css.raw({
    display: { base: "none", _belowRail: "grid" },
    gridTemplateColumns: "auto auto auto",
    gap: "2",
    padding: "[18px 16px 0]",
  }),
  moreKey: css.raw({
    display: "flex",
    alignItems: "center",
    minBlockSize: "48px",
    justifyContent: "center",
    paddingInline: "2",
    backgroundColor: "ink.800",
    color: "text",
    fontWeight: "800",
    textDecoration: "none",
  }),
};
