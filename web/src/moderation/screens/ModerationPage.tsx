/**
 * The moderation console: find a player by name, id or a pasted link, then
 * act on them and on what they put on public pages. Every act asks for a
 * reason in a sheet, and every act lands in the moderation log, which the
 * console shows on its front page, in the player's record and in full.
 *
 * Staff only. The route turns everybody else away, and each server function
 * behind the console asks for the role again.
 */

import { RadioList } from "#/ui/RadioList.tsx";
import { TextInput } from "#/ui/TextInput.tsx";
import { Tag } from "#/ui/Tag.tsx";
import { useInfiniteQuery, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate } from "@tanstack/react-router";
import { useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { mayGrant, outranks, ROLE_NAMES, type RoleName } from "#/auth/access.ts";
import type { Actor } from "#/auth/actor.ts";
import {
  DISPLAY_NAME_HINT,
  displayNameProblem,
  normalizeDisplayName,
} from "#/auth/display_name.ts";
import { useActor } from "#/auth/useActor.ts";
import { MapVisibilityKey } from "#/maps/components/MapCurationPanel.tsx";
import { describeWave, hasLeftovers, type BanOutcome } from "#/moderation/ban_wave.ts";
import { BanKey } from "#/moderation/components/BanKey.tsx";
import { VoidMatch } from "#/moderation/components/VoidMatch.tsx";
import { CloseLobbyKey } from "#/moderation/components/CloseLobbyKey.tsx";
import { ReasonedActKey } from "#/moderation/components/ReasonedActKey.tsx";
import { renameUserFn, setUserRoleFn, unbanUserFn } from "#/moderation/moderation.functions.ts";
import { moderationKeys } from "#/moderation/moderation.keys.ts";
import {
  moderationLogPagesQueryOptions,
  moderationLogQueryOptions,
  moderationMatchQueryOptions,
  moderationPlayerQueryOptions,
  moderationPlayersQueryOptions,
  moderationRecordQueryOptions,
} from "#/moderation/moderation.queries.ts";
import { failureStatus } from "#/moderation/moderation_failure.ts";
import {
  MODERATION_LOOKUP_MAX_LENGTH,
  MODERATION_PLAYER_CONTENT_LIMIT,
  MODERATION_RECORD_LIMIT,
  type ModerationLogEntry,
  type ModerationPlayer,
  type ModerationPlayerDetail,
} from "#/moderation/schemas.ts";
import { parseLookup, type PastedSubject } from "#/moderation/subject_link.ts";
import { dayKey, formatDay, formatShortDay, formatTime, formatWhen } from "#/moderation/when.ts";
import { RouterButton } from "#/ui/links.tsx";
import { BackLink } from "#/ui/BackKey.tsx";
import { Button } from "#/ui/Button.tsx";
import { Banner } from "#/ui/Banner.tsx";
import { EmptySheet } from "#/ui/EmptySheet.tsx";
import { RouterListRow } from "#/ui/ListRow.tsx";
import { Page, PageHeader, tabStyles } from "#/ui/Page.tsx";
import { Sheet, SheetBody, SheetFoot, SheetHead, SheetRow, SheetRows } from "#/ui/Sheet.tsx";
import { YouChip } from "#/ui/YouChip.tsx";
import { UserFacingError } from "#/user_facing_error.ts";
import { css } from "#styled/css";
import { HStack, Stack } from "#styled/jsx";

/** How many acts the console's front page lists. */
export const RECENT_LOG_LIMIT = 10;

const ROLE_LABELS: Record<RoleName, string> = {
  user: "Player",
  moderator: "Moderator",
  admin: "Admin",
};

/** A match's phase, as a moderator reads it beside the match's name. */
const PHASE_WORDS: Record<string, string> = {
  draft: "being set up",
  lobby: "an open lobby",
  pending: "waiting to start",
  starting: "starting",
  active: "in play",
  completed: "finished",
  cancelled: "closed",
};

export interface ModerationSearch {
  /** The text the lookup ran on: a name, an id or a pasted link. */
  q?: string;
  /** The id of the player whose panel is open. */
  player?: string;
  /** Which tab is open. The Find tab has none. */
  view?: "log";
  /** On the Log tab, the moderator whose acts alone are shown. */
  by?: string;
}

/** What the lookup reads a query as: a link is followed, anything else is searched. */
export function lookupOf(query: string): PastedSubject {
  return parseLookup(query);
}

export function ModerationPage({ search }: { search: ModerationSearch }) {
  const isLog = search.view === "log";
  return (
    <Page>
      <PageHeader title="Moderation" />
      <nav aria-label="Moderation" className={css(tabStyles.tabs)}>
        <Link
          // Else the router marks it current on the log too.
          activeOptions={{ exact: true }}
          aria-current={isLog ? undefined : "page"}
          className={css(tabStyles.tab, !isLog && tabStyles.tabSelected)}
          to="/moderation"
        >
          Find
        </Link>
        <Link
          aria-current={isLog ? "page" : undefined}
          className={css(tabStyles.tab, isLog && tabStyles.tabSelected)}
          search={{ view: "log" }}
          to="/moderation"
        >
          Log
        </Link>
      </nav>
      {isLog ? (
        <LogView by={search.by ?? null} />
      ) : (
        <FindView player={search.player ?? null} query={search.q ?? null} />
      )}
    </Page>
  );
}

/* ---------- Find ---------- */

function FindView({ player, query }: { player: string | null; query: string | null }) {
  // The row a moderator picked, so that going back to the results on a phone
  // lands focus on it again.
  const lastPicked = useRef<string | null>(null);
  if (player) lastPicked.current = player;

  return (
    <>
      <Lookup query={query} />
      {query === null && player === null ? (
        <RecentActs />
      ) : (
        <section className={css(styles.split, query === null && styles.splitAlone)}>
          {query !== null ? (
            <section className={css(styles.column, player !== null && styles.hideBelowRail)}>
              <Results lastPicked={lastPicked} picked={player} query={query} />
            </section>
          ) : null}
          <section className={css(styles.column, player === null && styles.hideBelowRail)}>
            {player !== null ? (
              <>
                {query !== null ? (
                  <section className={css(styles.onlyBelowRail)}>
                    <BackLink label="Results" search={{ q: query }} to="/moderation" />
                  </section>
                ) : null}
                <PlayerPanel key={player} userId={player} />
              </>
            ) : (
              <Sheet aria-label="No player picked" tone="well">
                <EmptySheet
                  headingLevel={3}
                  title="Pick a player to see their standing, what they posted and their record."
                />
              </Sheet>
            )}
          </section>
        </section>
      )}
    </>
  );
}

function Lookup({ query }: { query: string | null }) {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [typed, setTyped] = useState(query ?? "");
  // The field follows the address when it changes from elsewhere, as on Back.
  useEffect(() => setTyped(query ?? ""), [query]);
  // Counts lookups, so a slow one gives way to any sent after it.
  const lookups = useRef(0);

  async function handleSubmit(event: FormEvent): Promise<void> {
    event.preventDefault();
    const lookup = ++lookups.current;
    const text = typed.trim();
    if (text.length === 0) {
      await navigate({ to: "/moderation", search: {} });
      return;
    }
    const subject = lookupOf(text);
    if (subject.kind === "map") {
      // Maps are acted on from their own page, which has the staff keys.
      await navigate({ to: "/maps/$mapId", params: { mapId: subject.id } });
      return;
    }
    if (subject.kind === "match") {
      // An open lobby is closed from its own page; any other match lists its players here.
      const match = await queryClient
        .fetchQuery(moderationMatchQueryOptions(subject.id))
        .catch(() => null);
      if (lookup !== lookups.current) return;
      if (match?.phase === "lobby") {
        await navigate({ to: "/matches/$matchId", params: { matchId: subject.id } });
        return;
      }
    }
    await navigate({
      to: "/moderation",
      search: subject.kind === "player" ? { q: text, player: subject.id } : { q: text },
    });
  }

  return (
    <HStack
      align="flex-end"
      gap="2"
      as="form"
      data-moderation-pick=""
      onSubmit={(event: FormEvent) => void handleSubmit(event)}
      role="search"
    >
      <div className={css({ flexGrow: "1", minInlineSize: "0" })}>
        <TextInput
          autoComplete="off"
          description="A player's name or id, or a link to a profile, map, lobby or match."
          enterKeyHint="search"
          autoCorrect="off"
          spellCheck={false}
          label="Find a player"
          onChange={(value) => setTyped(value.slice(0, MODERATION_LOOKUP_MAX_LENGTH))}
          type="search"
          value={typed}
        />
      </div>
      <Button label="Find" type="submit" variant="secondary" css={styles.noShrink} />
    </HStack>
  );
}

function Results({
  lastPicked,
  picked,
  query,
}: {
  lastPicked: React.RefObject<string | null>;
  picked: string | null;
  query: string;
}) {
  const subject = lookupOf(query);
  if (subject.kind === "match")
    return (
      <MatchPlayers lastPicked={lastPicked} matchId={subject.id} picked={picked} query={query} />
    );
  if (subject.kind === "player")
    return (
      <LinkedPlayer lastPicked={lastPicked} picked={picked} playerId={subject.id} query={query} />
    );
  if (subject.kind === "map") {
    return (
      <Sheet aria-labelledby="moderation-results">
        <SheetHead>
          <h2 className={css({ textStyle: "h3" })} id="moderation-results">
            A map link
          </h2>
        </SheetHead>
        <SheetBody>
          <span className={css({ textStyle: "supporting", color: "text.secondary" })}>
            Maps are hidden and put back from their own page.
          </span>
          <RouterButton
            label="Open the map page"
            params={{ mapId: subject.id }}
            to="/maps/$mapId"
            variant="secondary"
          />
        </SheetBody>
      </Sheet>
    );
  }
  return (
    <PlayerResults lastPicked={lastPicked} lookup={subject.text} picked={picked} query={query} />
  );
}

/**
 * Back from a player on a phone: focus the row that was open, once the rows
 * are drawn.
 */
function useRefocusPicked(
  lastPicked: React.RefObject<string | null>,
  picked: string | null,
  rows: unknown,
): React.RefObject<HTMLUListElement | null> {
  const listRef = useRef<HTMLUListElement>(null);
  useEffect(() => {
    if (picked !== null || lastPicked.current === null || !rows) return;
    listRef.current
      ?.querySelector<HTMLElement>(`[data-player-id="${CSS.escape(lastPicked.current)}"]`)
      ?.focus();
  }, [picked, lastPicked, rows]);
  return listRef;
}

/** A pasted profile link: that player, read by id, and nobody whose name holds it. */
function LinkedPlayer({
  lastPicked,
  picked,
  playerId,
  query,
}: {
  lastPicked: React.RefObject<string | null>;
  picked: string | null;
  playerId: string;
  query: string;
}) {
  const linked = useQuery(moderationPlayerQueryOptions(playerId));
  const listRef = useRefocusPicked(lastPicked, picked, linked.data);

  if (linked.isError) {
    return failureStatus(linked.error) === 404 ? (
      <Sheet aria-label="No players found" tone="well">
        <EmptySheet headingLevel={3} title="No player has that id. It may have been typed wrong." />
      </Sheet>
    ) : (
      <Banner onRetry={() => linked.refetch()} title="The search didn't run" />
    );
  }
  if (linked.isPending) return <SkeletonSheet rows={1} />;
  return (
    <Sheet aria-labelledby="moderation-results">
      <SheetHead>
        <Stack gap="1">
          <h2 className={css({ textStyle: "h3" })} id="moderation-results">
            From the link you pasted
          </h2>
          <span className={css({ textStyle: "supporting", color: "text.secondary" })}>
            A profile link opens that player.
          </span>
        </Stack>
      </SheetHead>
      <PlayerRows listRef={listRef} picked={picked} players={[linked.data.player]} query={query} />
    </Sheet>
  );
}

function PlayerResults({
  lastPicked,
  lookup,
  picked,
  query,
}: {
  lastPicked: React.RefObject<string | null>;
  /** The text searched, which is the query cut to the search's limit. */
  lookup: string;
  picked: string | null;
  query: string;
}) {
  const results = useQuery(moderationPlayersQueryOptions(lookup));
  const listRef = useRefocusPicked(lastPicked, picked, results.data);

  if (results.isError) {
    return <Banner onRetry={() => results.refetch()} title="The search didn't run" />;
  }
  if (results.isPending) return <SkeletonSheet rows={3} />;
  const players = results.data.players;
  if (players.length === 0) {
    return (
      <Sheet aria-label="No players found" tone="well">
        <EmptySheet
          headingLevel={3}
          title={`No player matches "${lookup}". Try part of their name, their id, or paste a link to their profile.`}
        />
      </Sheet>
    );
  }
  return (
    <Sheet aria-labelledby="moderation-results">
      <SheetHead>
        <Stack gap="1">
          <h2 className={css({ textStyle: "h3" })} id="moderation-results">
            {`Players matching "${lookup}"`}
          </h2>
          <span className={css({ textStyle: "supporting", color: "text.secondary" })}>
            {count(players.length, "player", "players")}
          </span>
        </Stack>
      </SheetHead>
      <PlayerRows listRef={listRef} picked={picked} players={players} query={query} />
    </Sheet>
  );
}

function PlayerRows({
  listRef,
  picked,
  players,
  query,
}: {
  listRef?: React.Ref<HTMLUListElement>;
  picked: string | null;
  players: readonly ModerationPlayer[];
  query: string;
}) {
  const actor = useActor();
  return (
    <ul data-moderation-pick="" ref={listRef} className={css(styles.rows)}>
      {players.map((row) => {
        const isPicked = row.id === picked;
        return (
          <li key={row.id} className={css(styles.row, isPicked && styles.picked)}>
            <RouterListRow
              aria-current={isPicked ? "true" : undefined}
              data-player-id={row.id}
              end={row.id === actor?.userId ? <YouChip /> : undefined}
              meta={
                <HStack align="center" gap="2" wrap="wrap" as="span">
                  <RoleToken role={row.role} />
                  <StandingToken player={row} />
                </HStack>
              }
              search={{ q: query, player: row.id }}
              title={<span className={css(styles.userText)}>{row.name}</span>}
              to="/moderation"
            />
          </li>
        );
      })}
    </ul>
  );
}

function MatchPlayers({
  lastPicked,
  matchId,
  picked,
  query,
}: {
  lastPicked: React.RefObject<string | null>;
  matchId: string;
  picked: string | null;
  query: string;
}) {
  const match = useQuery(moderationMatchQueryOptions(matchId));
  const listRef = useRefocusPicked(lastPicked, picked, match.data);
  if (match.isError) {
    return failureStatus(match.error) === 404 ? (
      <Sheet aria-label="No such match" tone="well">
        <EmptySheet headingLevel={3} title="No match has that id. It may have been typed wrong." />
      </Sheet>
    ) : (
      <Banner onRetry={() => match.refetch()} title="The match didn't load" />
    );
  }
  if (match.isPending) return <SkeletonSheet rows={2} />;
  const { data } = match;
  const isLobby = data.phase === "lobby";
  return (
    <Sheet aria-labelledby="moderation-results">
      <SheetHead>
        <Stack gap="1">
          <h2 className={css({ textStyle: "h3" })} id="moderation-results">
            Players in this match
          </h2>
          <span className={css({ textStyle: "supporting", color: "text.secondary" })}>
            <span className={css(styles.userText)}>"{data.name}"</span> ·{" "}
            {PHASE_WORDS[data.phase] ?? data.phase}
            {data.startedAt ? ` · started ${formatShortDay(data.startedAt)}` : ""}
            {data.completedAt ? ` · ended ${formatShortDay(data.completedAt)}` : ""}. Pick a player
            to act on them.
          </span>
        </Stack>
      </SheetHead>
      {data.players.length === 0 ? (
        <SheetBody>
          <span className={css({ textStyle: "supporting", color: "text.secondary" })}>
            Nobody holds a seat in it.
          </span>
        </SheetBody>
      ) : (
        <PlayerRows listRef={listRef} picked={picked} players={data.players} query={query} />
      )}
      {isLobby ? (
        <SheetFoot>
          <span className={css({ textStyle: "supporting", color: "text.secondary" })}>
            An open lobby is closed from its own page.
          </span>
          <RouterButton
            label="Open the lobby page"
            params={{ matchId }}
            size="sm"
            to="/matches/$matchId"
            variant="secondary"
          />
        </SheetFoot>
      ) : (
        <VoidMatch key={matchId} match={data} />
      )}
    </Sheet>
  );
}

/* ---------- the player panel ---------- */

type Done =
  | { kind: "ban"; outcome: BanOutcome }
  | { kind: "unban" }
  | { kind: "rename"; from: string }
  | { kind: "role"; role: RoleName };

function PlayerPanel({ userId }: { userId: string }) {
  const actor = useActor();
  const queryClient = useQueryClient();
  const detailQuery = useQuery(moderationPlayerQueryOptions(userId));
  const headingRef = useRef<HTMLHeadingElement>(null);
  const doneRef = useRef<HTMLDivElement>(null);
  const [done, setDone] = useState<Done | null>(null);

  // A player picked from the results or opened from a link: say who it is.
  useEffect(() => {
    if (!detailQuery.data) return;
    if (document.activeElement?.closest("[data-moderation-pick]")) headingRef.current?.focus();
  }, [detailQuery.data]);

  // After an act, the banner that says what happened takes focus.
  useEffect(() => {
    if (done === null) return;
    const timer = window.setTimeout(() => doneRef.current?.focus(), 0);
    return () => window.clearTimeout(timer);
  }, [done]);

  function reload(): void {
    setDone(null);
    // Focus lands once the player is read again, after the sheet has let go of it.
    void queryClient
      .invalidateQueries({ queryKey: moderationKeys.all })
      .then(() => headingRef.current?.focus());
  }

  if (detailQuery.isPending) return <SkeletonSheet rows={4} />;
  if (detailQuery.isError) {
    return failureStatus(detailQuery.error) === 404 ? (
      <Sheet aria-label="No such player" tone="well">
        <EmptySheet headingLevel={3} title="No player has that id. It may have been typed wrong." />
      </Sheet>
    ) : (
      <Banner onRetry={() => detailQuery.refetch()} title="The player didn't load" />
    );
  }

  const detail = detailQuery.data;
  const { player } = detail;
  const isYou = player.id === actor?.userId;
  // Staff act only on those below them, which the server enforces; the keys
  // are left out for anyone else so a moderator is not offered a refusal.
  const mayAct = outranks(actor?.role, player.role);
  const mayChangeRole = mayAct && (actor?.can({ user: ["set-role"] }) ?? false);

  return (
    <Sheet aria-labelledby="moderation-player">
      <SheetHead>
        <section className={css(styles.panelHead)}>
          <div className={css(styles.identity)}>
            <div
              className={css(
                { display: "flex", flexDirection: "column", gap: "2" },
                styles.minZero,
              )}
            >
              <HStack align="center" gap="2" wrap="wrap">
                <h2
                  id="moderation-player"
                  ref={headingRef}
                  tabIndex={-1}
                  className={css(styles.name)}
                >
                  {player.name}
                </h2>
                {isYou ? <YouChip /> : null}
              </HStack>
              <p className={css(styles.metaLine)}>
                <RoleToken role={player.role} />
                <StandingToken player={player} />
                <span className={css({ textStyle: "supporting", color: "text.secondary" })}>
                  Joined {formatShortDay(player.joinedAt)}
                </span>
                <Link
                  params={{ playerId: player.id }}
                  to="/players/$playerId"
                  className={css(styles.textKey)}
                >
                  Profile
                </Link>
              </p>
            </div>
          </div>
          {mayAct ? (
            <HStack align="center" gap="2" wrap="wrap">
              {player.banned ? (
                <UnbanKey
                  onDone={() => setDone({ kind: "unban" })}
                  onReload={reload}
                  player={player}
                />
              ) : (
                <BanKey
                  lobbies={detail.lobbies}
                  maps={detail.maps}
                  onBanned={(outcome) => setDone({ kind: "ban", outcome })}
                  onReload={reload}
                  player={player}
                />
              )}
              <RenameKey
                onDone={() => setDone({ kind: "rename", from: player.name })}
                onReload={reload}
                player={player}
              />
              {mayChangeRole && actor ? (
                <RoleKey
                  actor={actor}
                  onDone={(role) => setDone({ kind: "role", role })}
                  onReload={reload}
                  player={player}
                />
              ) : null}
            </HStack>
          ) : null}
        </section>
      </SheetHead>
      {!mayAct || done ? (
        <SheetBody>
          {!mayAct ? <RankGuard actor={actor} player={player} /> : null}
          {done ? (
            <div ref={doneRef} role="status" tabIndex={-1} className={css(styles.done)}>
              <DoneBanner done={done} player={player} />
            </div>
          ) : null}
        </SheetBody>
      ) : null}
      <PlayerContent detail={detail} onReload={reload} />
      <PlayerRecord player={player} />
    </Sheet>
  );
}

function DoneBanner({ done, player }: { done: Done; player: ModerationPlayer }) {
  if (done.kind === "ban") {
    const { outcome } = done;
    const sentences = [
      ...describeWave(outcome),
      `They're told: ${outcome.publicReason}.`,
      "Each act is in the log with your reason.",
    ];
    return (
      <Banner
        description={sentences.join(" ")}
        status={hasLeftovers(outcome) ? "warning" : "success"}
        title={
          player.banned
            ? player.banExpires
              ? `Banned until ${formatWhen(player.banExpires)}`
              : "Banned, with no end"
            : "Banned"
        }
      />
    );
  }
  if (done.kind === "unban") {
    return (
      <Banner
        description="They can sign in and play again. The ban stays in the log, and maps hidden with it stay hidden until put back."
        status="success"
        title="Unbanned"
      />
    );
  }
  if (done.kind === "rename") {
    return (
      <Banner
        description={`Their name was ${done.from}. Both names are in the log with your reason.`}
        status="success"
        title={`Now ${player.name}`}
      />
    );
  }
  return (
    <Banner
      description="The change is in the log with your reason."
      status="success"
      title={`Now ${done.role === "admin" ? "an admin" : done.role === "moderator" ? "a moderator" : "a player"}`}
    />
  );
}

/** Why there are no keys on this panel, and who can act instead. */
function RankGuard({ actor, player }: { actor: Actor | null; player: ModerationPlayer }) {
  const [title, description] =
    player.id === actor?.userId
      ? [
          "This is your account",
          "Staff can't ban or rename themselves here, or change their own role.",
        ]
      : topRole(player.role) === "admin"
        ? [
            "You can't act on this account",
            `${player.name} is an admin. Nobody changes an admin from this console; it takes database access.`,
          ]
        : [
            "You can't act on this account",
            `${player.name} is a moderator, like you. Ask an admin to ban, unban or rename them, or change their role.`,
          ];
  return <Banner description={description} status="info" title={title} />;
}

function UnbanKey({
  onDone,
  onReload,
  player,
}: {
  onDone: () => void;
  onReload: () => void;
  player: ModerationPlayer;
}) {
  const queryClient = useQueryClient();
  return (
    <ReasonedActKey
      act={async (reason) => {
        await unbanUserFn({ data: { userId: player.id, reason } });
        await queryClient.invalidateQueries({ queryKey: moderationKeys.all });
      }}
      actName="the unban"
      confirmLabel="Unban"
      description="They can sign in and play again at once. The ban stays in the log, and your unban says it reverses it. Lobbies closed with the ban stay closed, and maps hidden with it stay hidden until you put them back."
      keyName={`Unban ${player.name}`}
      label="Unban…"
      onDone={onDone}
      onReload={onReload}
      size="md"
      subject="account"
      title={`Unban ${player.name}?`}
    />
  );
}

function RenameKey({
  onDone,
  onReload,
  player,
}: {
  onDone: () => void;
  onReload: () => void;
  player: ModerationPlayer;
}) {
  const queryClient = useQueryClient();
  const [name, setName] = useState(player.name);

  return (
    <ReasonedActKey
      act={async (reason) => {
        const problem = displayNameProblem(name);
        if (problem !== null) throw new UserFacingError(problem);
        const result = await renameUserFn({ data: { userId: player.id, name, reason } });
        if (!result.ok) throw new UserFacingError(result.error.message);
        // Names are drawn all over the site, so every read is out of date.
        await queryClient.invalidateQueries();
      }}
      actName="the rename"
      confirmLabel="Rename"
      description="The new name shows everywhere, past matches included. The player can't change it for 30 days."
      isConfirmDisabled={normalizeDisplayName(name) === player.name}
      keyName={`Rename ${player.name}`}
      label="Rename…"
      onDone={onDone}
      onOpen={() => setName(player.name)}
      onReload={onReload}
      size="md"
      subject="account"
      title={`Rename ${player.name}`}
    >
      <TextInput
        autoComplete="off"
        description={DISPLAY_NAME_HINT}
        spellCheck={false}
        label="New name"
        onChange={setName}
        type="text"
        value={name}
      />
    </ReasonedActKey>
  );
}

/** Give a player a role, for admins. Making an admin can't be undone here. */
function RoleKey({
  actor,
  onDone,
  onReload,
  player,
}: {
  actor: Actor;
  onDone: (role: RoleName) => void;
  onReload: () => void;
  player: ModerationPlayer;
}) {
  const queryClient = useQueryClient();
  const current = topRole(player.role);
  const choices = ROLE_NAMES.filter((name) => name !== current && mayGrant(actor.role, name));
  const [picked, setPicked] = useState<RoleName | null>(null);
  if (choices.length === 0) return null;
  // A pick from before their role last changed may now be the role they hold.
  const role = picked !== null && choices.includes(picked) ? picked : choices[0]!;

  return (
    <ReasonedActKey
      act={async (reason) => {
        await setUserRoleFn({ data: { userId: player.id, role, reason } });
        await queryClient.invalidateQueries({ queryKey: moderationKeys.all });
        onDone(role);
      }}
      actName="the role change"
      confirmLabel={role === "admin" ? "Make admin" : `Make ${ROLE_LABELS[role].toLowerCase()}`}
      description={`${player.name} is ${current === "moderator" ? "a moderator" : "a player"} now.`}
      isConfirmDisabled={role === current}
      keyName={`Change role of ${player.name}`}
      label="Change role…"
      onOpen={() => setPicked(null)}
      onReload={onReload}
      size="md"
      subject="account"
      title={`Change ${player.name}'s role`}
      warning={
        role === "admin"
          ? "Admins can't be changed from this console, by you or anyone. Undoing this takes database access."
          : undefined
      }
    >
      <RadioList
        label="New role"
        onChange={setPicked}
        options={choices.map((name) => ({ value: name, label: ROLE_LABELS[name] }))}
        value={role}
      />
    </ReasonedActKey>
  );
}

function PlayerContent({
  detail,
  onReload,
}: {
  detail: ModerationPlayerDetail;
  onReload: () => void;
}) {
  const isEmpty = detail.maps.length === 0 && detail.lobbies.length === 0;
  const capped = [
    detail.maps.length >= MODERATION_PLAYER_CONTENT_LIMIT
      ? `${MODERATION_PLAYER_CONTENT_LIMIT} maps`
      : null,
    detail.lobbies.length >= MODERATION_PLAYER_CONTENT_LIMIT
      ? `${MODERATION_PLAYER_CONTENT_LIMIT} open lobbies`
      : null,
  ].filter((part) => part !== null);
  return (
    <Section title="What they posted">
      {isEmpty ? (
        <SheetRow>
          <p className={css(styles.note)}>No maps or open lobbies.</p>
        </SheetRow>
      ) : null}
      {detail.maps.map((map) => (
        <ContentRow
          act={
            <MapVisibilityKey
              hiddenAt={map.hiddenAt}
              mapId={map.mapId}
              name={map.name}
              onReload={onReload}
              size="sm"
            />
          }
          key={map.mapId}
          kind="Map"
          meta={
            map.hiddenAt
              ? `Hidden from the catalog ${formatShortDay(map.hiddenAt)}`
              : "In the catalog"
          }
          name={
            <Link
              params={{ mapId: map.mapId }}
              to="/maps/$mapId"
              className={css(styles.subjectLink)}
            >
              {map.name}
            </Link>
          }
        />
      ))}
      {detail.lobbies.map((lobby) => (
        <ContentRow
          act={
            <CloseLobbyKey
              matchId={lobby.matchId}
              name={lobby.name}
              onReload={onReload}
              size="sm"
            />
          }
          key={lobby.matchId}
          kind="Lobby"
          meta={`${lobby.isPrivate ? "Private" : "Public"} · opened ${formatShortDay(lobby.createdAt)}`}
          name={
            <Link
              params={{ matchId: lobby.matchId }}
              to="/matches/$matchId"
              className={css(styles.subjectLink)}
            >
              {lobby.name}
            </Link>
          }
        />
      ))}
      {capped.length > 0 ? (
        <SheetRow>
          <p className={css(styles.note)}>Showing their newest {capped.join(" and ")}.</p>
        </SheetRow>
      ) : null}
    </Section>
  );
}

function ContentRow({
  act,
  kind,
  meta,
  name,
}: {
  act: ReactNode;
  kind: "Map" | "Lobby";
  meta: string;
  name: ReactNode;
}) {
  return (
    <SheetRow>
      <section className={css(styles.contentRow)}>
        <div className={css(styles.grow)}>
          <span className={css(styles.userText)}>{name}</span>
          <HStack align="center" gap="2" wrap="wrap" as="span">
            <Tag>{kind}</Tag>
            <span className={css({ textStyle: "supporting", color: "text.secondary" })}>
              {meta}
            </span>
          </HStack>
        </div>
        {act}
      </section>
    </SheetRow>
  );
}

function PlayerRecord({ player }: { player: ModerationPlayer }) {
  const record = useQuery(moderationRecordQueryOptions(player.id));
  const shown = new Set(record.data?.actions.map((entry) => entry.id));
  return (
    <Section title="Record">
      {record.isError ? (
        <SheetRow>
          <section className={css(styles.pad)}>
            <Banner onRetry={() => record.refetch()} title="The record didn't load" />
          </section>
        </SheetRow>
      ) : record.isPending ? (
        <SkeletonRows rows={2} />
      ) : record.data.actions.length === 0 ? (
        <SheetRow>
          <p className={css(styles.note)}>
            Nothing on record. Acts on them, their maps and their lobbies land here.
          </p>
        </SheetRow>
      ) : (
        <>
          {record.data.actions.map((entry) => (
            <SheetRow key={entry.id}>
              <ActRow entry={entry} ownerId={player.id} showsDay shown={shown} />
            </SheetRow>
          ))}
          {record.data.actions.length >= MODERATION_RECORD_LIMIT ? (
            <SheetRow>
              <p className={css(styles.note)}>Showing the newest {MODERATION_RECORD_LIMIT} acts.</p>
            </SheetRow>
          ) : null}
        </>
      )}
    </Section>
  );
}

function Section({ children, title }: { children: ReactNode; title: string }) {
  return (
    <SheetRows>
      <SheetRow css={styles.sectionHead}>
        <h3 className={css({ textStyle: "h4" })}>{title}</h3>
      </SheetRow>
      {children}
    </SheetRows>
  );
}

/* ---------- the log ---------- */

function RecentActs() {
  const log = useQuery(moderationLogQueryOptions({ limit: RECENT_LOG_LIMIT }));
  return (
    <Sheet aria-labelledby="moderation-recent">
      <SheetHead
        actions={
          <Link search={{ view: "log" }} to="/moderation" className={css(styles.textKey)}>
            Full log
          </Link>
        }
      >
        <h2 className={css({ textStyle: "h3" })} id="moderation-recent">
          Recent acts
        </h2>
      </SheetHead>
      <LogBody
        emptyText="No acts yet"
        entries={log.data?.actions}
        isFailed={log.isError}
        onRetry={() => void log.refetch()}
      />
    </Sheet>
  );
}

function LogView({ by }: { by: string | null }) {
  const log = useInfiniteQuery(moderationLogPagesQueryOptions(by));
  const filterRef = useRef<HTMLParagraphElement>(null);
  const entries = log.data?.pages.flatMap((page) => page.actions);
  const byName = entries?.find((entry) => entry.actorUserId === by)?.actorName;

  // A moderator's name was picked: land on the line that says the log is narrowed.
  useEffect(() => {
    if (by !== null && document.activeElement?.hasAttribute("data-actor-filter")) {
      filterRef.current?.focus();
    }
  }, [by]);

  return (
    <Stack gap="3">
      {by === null ? (
        <span className={css({ textStyle: "supporting", color: "text.secondary" })}>
          Pick a moderator's name to see only their acts.
        </span>
      ) : (
        <HStack align="center" gap="3" wrap="wrap">
          <p ref={filterRef} tabIndex={-1} className={css(styles.filterLine)}>
            Acts by <b>{byName ?? "this moderator"}</b>
          </p>
          <Link search={{ view: "log" }} to="/moderation" className={css(styles.textKey)}>
            Show every moderator
          </Link>
        </HStack>
      )}
      <Sheet aria-label={byName ? `Acts by ${byName}` : "Moderation log"}>
        <LogBody
          emptyText={by === null ? "No acts yet" : "No acts by this moderator."}
          entries={entries}
          isFailed={log.isError}
          onRetry={() => void log.refetch()}
        />
        {entries && entries.length > 0 ? (
          <SheetFoot>
            <span className={css({ textStyle: "supporting", color: "text.secondary" })}>
              Every act, with its reason. Nothing here can be edited or removed.
            </span>
            {log.hasNextPage ? (
              <Button
                clickAction={async () => {
                  await log.fetchNextPage();
                }}
                label="Older acts"
                size="sm"
                variant="secondary"
              />
            ) : null}
          </SheetFoot>
        ) : null}
      </Sheet>
    </Stack>
  );
}

function LogBody({
  emptyText,
  entries,
  isFailed,
  onRetry,
}: {
  emptyText: string;
  entries: ModerationLogEntry[] | undefined;
  isFailed: boolean;
  onRetry: () => void;
}) {
  if (isFailed) {
    return (
      <SheetBody>
        <Banner onRetry={onRetry} title="The log didn't load" />
      </SheetBody>
    );
  }
  if (entries === undefined) return <SkeletonRows rows={3} />;
  if (entries.length === 0) {
    return (
      <SheetBody>
        <span className={css({ textStyle: "supporting", color: "text.secondary" })}>
          {emptyText}
        </span>
      </SheetBody>
    );
  }
  const days = groupByDay(entries);
  const shown = new Set(entries.map((entry) => entry.id));
  return (
    <>
      {days.map(([day, rows]) => (
        <SheetRows key={day}>
          <SheetRow css={styles.dayHead}>
            <h3 className={css({ textStyle: "h5", color: "text.secondary" })}>
              {formatDay(rows[0]!.createdAt)}
            </h3>
          </SheetRow>
          {rows.map((entry) => (
            <SheetRow key={entry.id}>
              <ActRow entry={entry} shown={shown} />
            </SheetRow>
          ))}
        </SheetRows>
      ))}
    </>
  );
}

function groupByDay(entries: readonly ModerationLogEntry[]): [string, ModerationLogEntry[]][] {
  const days = new Map<string, ModerationLogEntry[]>();
  for (const entry of entries) {
    const key = dayKey(entry.createdAt);
    days.set(key, [...(days.get(key) ?? []), entry]);
  }
  return [...days];
}

/**
 * One act as a sentence: who did what to which subject, then the reason.
 * `ownerId` is the player whose record this is, so acts on them read "them".
 */
function ActRow({
  entry,
  ownerId,
  showsDay = false,
  shown,
}: {
  entry: ModerationLogEntry;
  ownerId?: string;
  showsDay?: boolean;
  /** The acts drawn beside this one. A reversal links to the act it undid only when it is here. */
  shown: ReadonlySet<string>;
}) {
  const isAboutOwner = entry.subjectType === "user" && entry.subjectId === ownerId;
  const extra = actExtra(entry);
  return (
    <article id={`act-${entry.id}`} className={css(styles.act)}>
      <span className={css(styles.time)}>
        {showsDay ? `${formatShortDay(entry.createdAt)}, ` : ""}
        {formatTime(entry.createdAt)}
        <span className={css(styles.utc)}> UTC</span>
      </span>
      <div className={css({ display: "flex", flexDirection: "column", gap: "1" }, styles.minZero)}>
        <span className={css({ textStyle: "body", color: "text" })}>
          <Link
            aria-label={`Show only acts by ${entry.actorName}`}
            data-actor-filter=""
            search={{ view: "log", by: entry.actorUserId }}
            title="Show only their acts"
            to="/moderation"
            className={css(styles.actor)}
          >
            {entry.actorName}
          </Link>{" "}
          <ActSentence entry={entry} isAboutOwner={isAboutOwner} ownerId={ownerId} />
        </span>
        {entry.reverses ? (
          <span className={css({ textStyle: "supporting", color: "text.secondary" })}>
            {shown.has(entry.reverses.id) ? (
              <a href={`#act-${entry.reverses.id}`} className={css(styles.subjectLink)}>
                {reversalText(entry)}
              </a>
            ) : (
              reversalText(entry)
            )}
          </span>
        ) : null}
        <span className={css(styles.reason)}>
          {/* Inline, so the tag starts the line the reason runs on and never sits alone. */}
          {isAboutOwner ? null : (
            <span className={css(styles.inlineToken)}>
              <Tag>{subjectKind(entry)}</Tag>
            </span>
          )}
          "{entry.reason}"{extra.length > 0 ? ` · ${extra.join(" · ")}` : ""}
        </span>
      </div>
    </article>
  );
}

function ActSentence({
  entry,
  isAboutOwner,
  ownerId,
}: {
  entry: ModerationLogEntry;
  isAboutOwner: boolean;
  ownerId?: string;
}) {
  // On a player's record, their own maps and lobbies are "their".
  const their = ownerId !== undefined ? "their" : "the";
  const subject = isAboutOwner ? "them" : <SubjectLink entry={entry} />;
  switch (entry.action) {
    case "user.ban":
      return <>banned {subject}</>;
    case "user.unban":
      return <>unbanned {subject}</>;
    case "user.rename":
      return <>renamed {subject}</>;
    case "user.set-role": {
      const role = entry.details?.role;
      const named =
        role === "admin" ? "an admin" : role === "moderator" ? "a moderator" : "a player";
      return (
        <>
          made {subject} {named}
        </>
      );
    }
    case "map.hide":
      return (
        <>
          hid {their} map {subject}
        </>
      );
    case "map.unhide":
      return (
        <>
          put back {their} map {subject}
        </>
      );
    case "map.rank":
      return (
        <>
          ranked {their} map {subject}
        </>
      );
    case "map.retag":
      return (
        <>
          retagged {their} map {subject}
        </>
      );
    case "match.close":
      return (
        <>
          closed {their} lobby {subject}
        </>
      );
    case "match.void":
      return (
        <>
          voided {their} match {subject}
        </>
      );
  }
}

/** Where a logged act points, named, as a link a moderator can follow. */
function SubjectLink({ entry }: { entry: ModerationLogEntry }) {
  const name = <span className={css(styles.userText)}>{entry.subjectName ?? entry.subjectId}</span>;
  switch (entry.subjectType) {
    case "user":
      return (
        <Link
          search={{ player: entry.subjectId }}
          to="/moderation"
          className={css(styles.subjectLink)}
        >
          {name}
        </Link>
      );
    case "map":
    case "map_revision":
      return (
        <Link
          params={{ mapId: entry.subjectId.split(":")[0]! }}
          to="/maps/$mapId"
          className={css(styles.subjectLink)}
        >
          {name}
        </Link>
      );
    case "match":
      return (
        <Link
          params={{ matchId: entry.subjectId }}
          to="/matches/$matchId"
          className={css(styles.subjectLink)}
        >
          {name}
        </Link>
      );
  }
}

function subjectKind(entry: ModerationLogEntry): "Player" | "Map" | "Lobby" | "Match" {
  switch (entry.subjectType) {
    case "user":
      return "Player";
    case "map":
    case "map_revision":
      return "Map";
    case "match":
      return entry.action === "match.close" ? "Lobby" : "Match";
  }
}

/** For a ban, its length and what they're told; for a rename, both names; for a rank, the rank. */
function actExtra(entry: ModerationLogEntry): string[] {
  const details = entry.details ?? {};
  if (entry.action === "user.ban") {
    const seconds = details.expiresInSeconds;
    return [
      typeof seconds === "number"
        ? count(Math.round(seconds / 86_400), "day", "days")
        : "Permanent",
      typeof details.publicReason === "string" ? `told: ${details.publicReason}` : null,
    ].filter((part) => part !== null);
  }
  if (entry.action === "user.rename") return [`${details.from} to ${details.to}`];
  if (entry.action === "map.rank" && typeof details.rank === "string")
    return [`Rank ${details.rank}`];
  return [];
}

/* ---------- small parts ---------- */

function reversalText(entry: ModerationLogEntry): string {
  const reverses = entry.reverses!;
  const act = entry.action === "user.unban" ? "ban" : "hide";
  return `Reverses ${reverses.actorName}'s ${act} of ${formatShortDay(reverses.createdAt)}`;
}

function topRole(role: string): RoleName {
  const names = role.split(",").map((name) => name.trim());
  return (["admin", "moderator"] as const).find((name) => names.includes(name)) ?? "user";
}

function RoleToken({ role }: { role: string }) {
  const top = topRole(role);
  return top === "user" ? (
    <Tag>{ROLE_LABELS.user}</Tag>
  ) : (
    <Tag tone="staff">{ROLE_LABELS[top]}</Tag>
  );
}

function StandingToken({ player }: { player: ModerationPlayer }) {
  if (!player.banned) return <Tag tone="ok">Not banned</Tag>;
  return (
    <Tag tone="danger">
      {player.banExpires ? `Banned until ${formatShortDay(player.banExpires)}` : "Banned, no end"}
    </Tag>
  );
}

function SkeletonSheet({ rows }: { rows: number }) {
  return (
    <Sheet aria-busy="true" aria-label="Loading">
      <SkeletonRows rows={rows} />
    </Sheet>
  );
}

/** Placeholders shaped like the rows they stand for: a title line and a meta line. */
function SkeletonRows({ rows }: { rows: number }) {
  return (
    <SheetRows hasTopRule={false}>
      {Array.from({ length: rows }, (_, index) => (
        <SheetRow key={index}>
          <div className={css({ display: "flex", flexDirection: "column", gap: "2" }, styles.pad)}>
            <span className={css(styles.skeletonLine, styles.skeletonTitle)} />
            <span className={css(styles.skeletonLine, styles.skeletonMeta)} />
          </div>
        </SheetRow>
      ))}
    </SheetRows>
  );
}

function count(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`;
}

const styles = {
  split: css.raw({
    display: "grid",
    gridTemplateColumns: { base: "{sizes.rail} minmax(0, 1fr)", _belowRail: "minmax(0, 1fr)" },
    alignItems: "start",
    gap: { base: "6", _phone: "4" },
  }),
  noShrink: css.raw({ flexShrink: "0" }),
  splitAlone: css.raw({
    gridTemplateColumns: { base: "minmax(0, 1fr)", _belowRail: "minmax(0, 1fr)" },
  }),
  column: css.raw({ display: "flex", flexDirection: "column", gap: "2", minInlineSize: "0" }),
  hideBelowRail: css.raw({ display: { base: "flex", _belowRail: "none" } }),
  onlyBelowRail: css.raw({ display: { base: "none", _belowRail: "flex" } }),
  rows: css.raw({
    margin: "0",
    padding: "0",
    listStyle: "none",
    borderBlockStartColor: "rule",
    borderBlockStartStyle: "solid",
    borderBlockStartWidth: "1px",
  }),
  row: css.raw({
    borderBlockStartColor: "rule",
    borderBlockStartStyle: "solid",
    borderBlockStartWidth: { base: "1px", _firstChild: "0" },
  }),
  // Paper and an outline, so the pick never rides on color alone.
  picked: css.raw({ backgroundColor: "paper", boxShadow: "inset 0 0 0 2px {colors.mark}" }),
  panelHead: css.raw({
    display: "flex",
    flexWrap: "wrap",
    alignItems: "center",
    justifyContent: "space-between",
    gap: "[12px 16px]",
    inlineSize: "100%",
  }),
  identity: css.raw({
    display: "flex",
    alignItems: "center",
    gap: "3",
    flexGrow: "1",
    flexBasis: "280px",
    minInlineSize: "0",
  }),
  name: css.raw({ textStyle: "h3", overflowWrap: "anywhere", outline: "none" }),
  metaLine: css.raw({
    display: "flex",
    alignItems: "center",
    gap: "2",
    flexWrap: "wrap",
    margin: "0",
  }),
  minZero: css.raw({ minInlineSize: "0" }),
  grow: css.raw({
    display: "flex",
    flexDirection: "column",
    gap: "1",
    flexGrow: "1",
    minInlineSize: "0",
  }),
  done: css.raw({ outline: "none" }),
  // A text key in a line of text, with a hit area a thumb can find.
  textKey: css.raw({
    display: "inline-flex",
    alignItems: "center",
    minBlockSize: { base: "28px", _coarse: "44px" },
    marginBlock: { base: "[-4px]", _coarse: "[-12px]" },
    color: "mark",
    fontSize: "13.5",
    fontWeight: "600",
    textDecorationLine: "underline",
    textUnderlineOffset: "3px",
  }),
  sectionHead: css.raw({ paddingBlock: "[14px 6px]", paddingInline: { base: "5", _phone: "4" } }),
  dayHead: css.raw({
    paddingBlock: "[10px 4px]",
    paddingInline: { base: "5", _phone: "4" },
    backgroundColor: "paper",
  }),
  contentRow: css.raw({
    display: "flex",
    alignItems: { base: "center", _phone: "flex-start" },
    flexDirection: { base: "row", _phone: "column" },
    gap: "3",
    paddingBlock: "3",
    paddingInline: { base: "5", _phone: "4" },
  }),
  userText: css.raw({ overflowWrap: "anywhere", fontWeight: "600" }),
  subjectLink: css.raw({
    color: "mark",
    textDecorationLine: { base: "none", _hover: "underline", _focusVisible: "underline" },
  }),
  actor: css.raw({
    color: "text",
    fontWeight: "700",
    textDecorationLine: "underline",
    textDecorationColor: "{colors.rule.strong}",
    textUnderlineOffset: "3px",
  }),
  act: css.raw({
    display: "grid",
    gridTemplateColumns: { base: "112px minmax(0, 1fr)", _phone: "minmax(0, 1fr)" },
    gap: { base: "4", _phone: "0.5" },
    paddingBlock: "3",
    paddingInline: { base: "5", _phone: "4" },
  }),
  time: css.raw({
    textStyle: "supporting",
    color: "text.secondary",
    fontVariantNumeric: "tabular-nums",
    paddingBlockStart: "0.5",
  }),
  utc: css.raw({ fontSize: "12" }),
  reason: css.raw({ textStyle: "supporting", color: "text.secondary", overflowWrap: "anywhere" }),
  inlineToken: css.raw({ display: "inline-flex", marginInlineEnd: "2", verticalAlign: "middle" }),
  filterLine: css.raw({ textStyle: "body", color: "text", margin: "0", outline: "none" }),
  note: css.raw({
    margin: "0",
    paddingBlock: "3",
    paddingInline: { base: "5", _phone: "4" },
    color: "text.secondary",
    fontSize: "13.5",
  }),
  pad: css.raw({ paddingBlock: "3", paddingInline: { base: "5", _phone: "4" } }),
  skeletonLine: css.raw({ display: "block", backgroundColor: "paper.well" }),
  skeletonTitle: css.raw({ blockSize: "16px", inlineSize: "40%" }),
  skeletonMeta: css.raw({ blockSize: "12px", inlineSize: "64%" }),
};
