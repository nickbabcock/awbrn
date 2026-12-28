/*
 * A lobby is a wait, and the one thing worth doing during it is choosing who
 * commands, so the seat leads. Other seats show that they have chosen, but not
 * whom, until the match starts.
 */

import { useMutation, useQuery, useQueryClient, useSuspenseQuery } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useAppSession } from "#/auth/useAppSession.ts";
import { useSignInSearch } from "#/auth/useSignInSearch.ts";
import { getCoById } from "#/co_roster.ts";
import { coTierListFor } from "#/co_tiers.ts";
import { FactionCrest } from "#/components/FactionCrest.tsx";
import { FactionLogo } from "#/components/FactionLogo.tsx";
import { defaultFactionIdForSlot, factions, getFactionById } from "#/factions.ts";
import { seatArmies } from "#/matches/seat_armies.ts";
import { mapCatalogEntryQueryOptions, mapRevisionQueryOptions } from "#/maps/maps.queries.ts";
import {
  lobbyPollInterval,
  lobbySignature,
  STARTING_POLL_INTERVAL_MS,
} from "#/matches/lobby_poll.ts";
import { invitePath, lobbyStatus } from "#/matches/lobby_status.ts";
import { ordinal } from "#/matches/match_history.ts";
import { isDraftAlike, type BanDraft } from "#/matches/ban_lists.ts";
import { banDraft, seatBans, seatsAlike } from "#/matches/co_bans.ts";
import { Restrictions } from "#/matches/components/Restrictions.tsx";
import { BanEditor } from "#/matches/components/SeatBans.tsx";
import { UnitBanEditor } from "#/matches/components/UnitRules.tsx";
import { TeamKey, TeamShape, TeamTag } from "#/matches/components/Teams.tsx";
import type { UnitKind } from "#/wasm/awbrn_wasm.js";
import { labTiles, unitRules, type UnitRules } from "#/matches/unit_rules.ts";
import { mutateMatchFn } from "#/matches/matches.functions.ts";
import { invalidateMatchLists } from "#/matches/matches.keys.ts";
import { useActor } from "#/auth/useActor.ts";
import { CloseLobbyKey } from "#/moderation/components/CloseLobbyKey.tsx";
import { matchDetailQueryOptions } from "#/matches/matches.queries.ts";
import type { MatchMutationRequest, MatchParticipantSnapshot } from "#/matches/schemas.ts";
import { projectSeatChanges } from "#/matches/seat_changes.ts";
import { useSeatChanges } from "#/matches/useSeatChanges.ts";
import { ClosedPairing } from "#/matchmaking/screens/RankedPendingPage.tsx";
import { Others } from "#/play/Bout.tsx";
import { useOpeningCo } from "#/play/opening_co.ts";
import { PlayerLink } from "#/players/components/PlayerLink.tsx";
import { SeatFace } from "#/play/Opponents.tsx";
import { BattlefieldPicture, SetupStage, setupStyles } from "#/play/setup.tsx";
import { TaskDock } from "#/play/TaskDock.tsx";
import { clockTerms } from "#/play/terms.ts";
import { TierPicker } from "#/play/TierPicker.tsx";
import { Button } from "#/ui/Button.tsx";
import { RouterButton } from "#/ui/links.tsx";
import { BackLink } from "#/ui/BackKey.tsx";
import { CoFace } from "#/components/CoFace.tsx";
import { Banner } from "#/ui/Banner.tsx";
import { IconCheck, IconLink } from "#/ui/icons.tsx";
import { ModalSheet } from "#/ui/ModalSheet.tsx";
import { Page } from "#/ui/Page.tsx";
import { Sheet, SheetFoot, SheetHead, SheetRow, SheetRows } from "#/ui/Sheet.tsx";
import { Terms } from "#/ui/Terms.tsx";
import { YouChip } from "#/ui/YouChip.tsx";
import { css } from "#styled/css";
import { HStack, Stack, VisuallyHidden } from "#styled/jsx";

export function MatchLobbyPage({
  matchId,
  joinSlug,
}: {
  matchId: string;
  joinSlug: string | null;
}) {
  const { data: match } = useSuspenseQuery(matchDetailQueryOptions(matchId, joinSlug));
  // A ranked pairing is canceled when its window closes, and lands here: it
  // owes nothing now, so it is a banner back to Ranked. A canceled lobby was
  // closed, by its host, its last player leaving, a moderator or its host's
  // ban, and its banner leads back to Play. The server sends anyone but staff
  // a fixed name in place of its own.
  if (match.phase === "cancelled") {
    return match.pool === null ? (
      <ClosedLobby name={match.name} />
    ) : (
      <ClosedPairing match={match} />
    );
  }
  return <LobbyRoom joinSlug={joinSlug} matchId={matchId} />;
}

function ClosedLobby({ name }: { name: string }) {
  return (
    <Page>
      <h1>{name}</h1>
      <Banner
        action={<RouterButton label="Play" size="sm" to="/matches" />}
        status="warning"
        title="This lobby was closed"
      />
    </Page>
  );
}

function LobbyRoom({ matchId, joinSlug }: { matchId: string; joinSlug: string | null }) {
  const queryClient = useQueryClient();
  const session = useAppSession();
  const actor = useActor();
  const signInSearch = useSignInSearch();
  const [actionError, setActionError] = useState<string | null>(null);
  const [pendingAction, setPendingAction] = useState<string | null>(null);
  const [leavingSlot, setLeavingSlot] = useState<number | null>(null);
  const [isCloseOpen, setIsCloseOpen] = useState(false);
  const [lastChangeAt, setLastChangeAt] = useState(() => Date.now());
  const [activeSlot, setActiveSlot] = useState<number | null>(null);
  const detailQueryOptions = matchDetailQueryOptions(matchId, joinSlug);
  // Poll for changes to other seats and the match phase. Local choices stay
  // visible until the server accepts them.
  const { data: confirmedMatch } = useSuspenseQuery({
    ...detailQueryOptions,
    // The app turns focus refetching off, which is right for a page you read
    // once. A lobby is the opposite: coming back to the tab after hours is the
    // most common way a play-by-web wait ends, and it must not show yesterday.
    refetchOnWindowFocus: true,
    refetchInterval: (query) => {
      if (pendingAction !== null) return false;

      const phase = query.state.data?.phase ?? null;
      if (phase === "starting") return STARTING_POLL_INTERVAL_MS;
      if (phase !== "lobby") return false;

      return lobbyPollInterval(Date.now() - lastChangeAt);
    },
  });
  const currentUserId = session?.user.id ?? null;
  const seatChanges = useSeatChanges(
    JSON.stringify([matchId, joinSlug, currentUserId]),
    async (slotIndex, patch) => {
      const response = await mutateMatchFn({
        data: { matchId, action: { action: "updateParticipant", slotIndex, joinSlug, ...patch } },
      });
      await queryClient.cancelQueries({ queryKey: detailQueryOptions.queryKey });
      queryClient.setQueryData(detailQueryOptions.queryKey, response.match);
    },
    () =>
      Promise.all([
        queryClient.invalidateQueries({ queryKey: detailQueryOptions.queryKey }),
        invalidateMatchLists(queryClient),
      ]),
  );
  useEffect(() => {
    seatChanges.changes.reconcile(confirmedMatch, currentUserId);
  }, [confirmedMatch, currentUserId, seatChanges.changes, seatChanges.intents]);
  const match = projectSeatChanges(confirmedMatch, currentUserId, seatChanges.intents);
  const seatError = Array.from(seatChanges.intents.values()).find((intent) => intent.error)?.error;
  const mapQuery = useQuery(mapRevisionQueryOptions(match.mapId, match.mapRevision));
  const mapData = mapQuery.data ?? null;
  const mapEntryQuery = useQuery(mapCatalogEntryQueryOptions(match.mapId, match.mapRevision));
  const mapEntry = mapEntryQuery.data ?? null;
  // The map decides which army each seat holds, so a seat cannot be claimed
  // before the map arrives.
  const slotFactionIds = mapData?.slotFactionIds ?? null;
  const teams = match.settings.teams ?? [];
  const isTeamMatch = teams.length > 0;
  const isHost = currentUserId !== null && currentUserId === match.creatorUserId;
  const tierList = coTierListFor({
    fogEnabled: match.settings.fogEnabled,
    playerCount: match.maxPlayers,
  });
  // The origin is unknown while rendering on the server. Resolving it after
  // mount keeps the row present in the first paint.
  const [origin, setOrigin] = useState("");

  useEffect(() => {
    setOrigin(window.location.origin);
  }, []);

  // Any real movement in the lobby restarts the poll at its quickest step, so
  // a page that has been quiet for hours becomes attentive again the moment
  // someone arrives.
  const signature = lobbySignature(match);
  const signatureRef = useRef(signature);
  useEffect(() => {
    if (signatureRef.current === signature) return;
    signatureRef.current = signature;
    setLastChangeAt(Date.now());
  }, [signature]);

  const participantsBySlot = useMemo(
    () => new Map(match.participants.map((participant) => [participant.slotIndex, participant])),
    [match],
  );
  const slots = Array.from({ length: match.maxPlayers }, (_, slotIndex) => slotIndex);
  const ownedSlots = slots.filter(
    (slotIndex) =>
      currentUserId !== null && participantsBySlot.get(slotIndex)?.userId === currentUserId,
  );
  const openSlots = slots.filter((slotIndex) => !participantsBySlot.has(slotIndex));
  // An open seat whose map army another seat took has the side that seat left.
  const armies = useMemo(
    () =>
      slotFactionIds === null
        ? null
        : seatArmies(
            slotFactionIds,
            new Map(match.participants.map((seat) => [seat.slotIndex, seat.factionId])),
            factions.map((faction) => faction.id),
          ),
    [match, slotFactionIds],
  );
  const hasOwnedSeat = ownedSlots.length > 0;
  const canClaim =
    session !== null && (match.settings.hotseatEnabled || !hasOwnedSeat) && slotFactionIds !== null;
  // The seat the briefing and the picker are for: the one the viewer chose in
  // a hotseat lobby, or else their first.
  const seatSlot =
    activeSlot !== null && ownedSlots.includes(activeSlot) ? activeSlot : (ownedSlots[0] ?? null);
  const seat = seatSlot === null ? null : (participantsBySlot.get(seatSlot) ?? null);
  // The picker hides this seat's bans: All and its own.
  const bannedCoIds = useMemo(
    () => seatBans(match.settings, seatSlot ?? 0),
    [match.settings, seatSlot],
  );
  const viewerTeam = seatSlot === null ? null : (teams[seatSlot] ?? null);
  // The host edits the bans of the seats no person holds, so no player's list
  // changes under them.
  const lockedBanSlots = new Set(
    match.participants.filter((entry) => entry.userId !== null).map((entry) => entry.slotIndex),
  );
  const areBansAlike = seatsAlike(match.settings, match.maxPlayers);
  // A 1v1 always waits on an open seat, so there the host's Edit shows only
  // once the lists differ: an ordinary 1v1 lobby stays as it was.
  const units = unitRules(match.settings, match.maxPlayers);
  const hasEditableSeat = isHost && lockedBanSlots.size < match.maxPlayers;
  const canEditBans = hasEditableSeat && (match.maxPlayers > 2 || !areBansAlike);
  const canEditUnits = hasEditableSeat && (match.maxPlayers > 2 || !isDraftAlike(units.bans));

  // The lists as the editor opened, so a close saves only what this editor
  // changed, never an older copy of a seat edited elsewhere meanwhile.
  const [banEdit, setBanEdit] = useState<{ opened: BanDraft; draft: BanDraft } | null>(null);
  const [unitEdit, setUnitEdit] = useState<{ opened: UnitRules; draft: UnitRules } | null>(null);

  // A seat opens on a commander (the player's last, else Andy), so the
  // briefing leads with a face and Ready is the filled key from the first look,
  // as in a ranked pairing. It is only shown until the player acts: Ready
  // saves it first, and a tap on another face replaces it.
  const needsOpeningCo =
    seat !== null && seat.coId === null && !seat.ready && confirmedMatch.phase === "lobby";
  const openingCo = useOpeningCo({
    bannedCoIds,
    exceptMatchId: matchId,
    isEnabled: needsOpeningCo,
  });
  const shownCoId = seat?.coId ?? (needsOpeningCo ? (openingCo ?? null) : null);

  const matchMutation = useMutation({
    mutationFn: (action: MatchMutationRequest) => mutateMatchFn({ data: { matchId, action } }),
    onMutate: () => queryClient.cancelQueries({ queryKey: detailQueryOptions.queryKey }),
    onError: (error) => {
      setActionError(error instanceof Error ? error.message : "Lobby update failed.");
    },
    onSuccess: async (response) => {
      await queryClient.cancelQueries({ queryKey: detailQueryOptions.queryKey });
      queryClient.setQueryData(detailQueryOptions.queryKey, response.match);
      await invalidateMatchLists(queryClient);
    },
  });

  async function submitAction(action: MatchMutationRequest, pendingLabel: string): Promise<void> {
    if (action.action === "updateParticipant") {
      if (pendingAction !== null || confirmedMatch.phase !== "lobby") return;
      const { coId, factionId, ready, slotIndex } = action;
      if (ready !== undefined && seatChanges.changes.getSnapshot().intents.size > 0) return;
      seatChanges.changes.select(slotIndex, {
        ...(coId !== undefined ? { coId, ready: false } : {}),
        ...(factionId !== undefined ? { factionId, ready: false } : {}),
        ...(ready !== undefined ? { ready } : {}),
      });
      return;
    }
    if (seatChanges.changes.getSnapshot().isSaving || pendingAction !== null) return;
    setPendingAction(pendingLabel);
    setActionError(null);
    try {
      await matchMutation.mutateAsync(action);
    } catch {
      // The mutation error handler shows the message.
    } finally {
      setPendingAction(null);
    }
  }

  function claim(slotIndex: number): void {
    const factionId = armies?.[slotIndex] ?? null;
    if (factionId === null) return;
    void submitAction({ action: "join", slotIndex, factionId, joinSlug }, `join-${slotIndex}`);
  }

  /**
   * Save the host's ban edits as the editor closes: one write per changed
   * seat, so a CPU picks again at most once and nobody watches a list change
   * face by face.
   */
  async function saveSeatBans<T>(
    opened: BanDraft<T>,
    draft: BanDraft<T>,
    kind: "bans" | "units",
    listFor: (own: T[]) => { coIds: number[] } | { unitBans: UnitKind[] },
  ): Promise<void> {
    if (pendingAction !== null || !isLobby) return;
    const changed = draft.seats.flatMap((own, slotIndex) =>
      !lockedBanSlots.has(slotIndex) && own.join() !== opened.seats[slotIndex]!.join()
        ? [{ slotIndex, ...listFor(own) }]
        : [],
    );
    if (changed.length === 0) return;
    setPendingAction(kind);
    setActionError(null);
    try {
      // A poll already in flight would land the old lists over the saved ones.
      await queryClient.cancelQueries({ queryKey: detailQueryOptions.queryKey });
      for (const change of changed) {
        const response = await mutateMatchFn({
          data: { matchId, action: { action: "setSeatBans", ...change } },
        });
        queryClient.setQueryData(detailQueryOptions.queryKey, response.match);
      }
    } catch (error) {
      setActionError(error instanceof Error ? error.message : "Lobby update failed.");
      await queryClient.invalidateQueries({ queryKey: detailQueryOptions.queryKey });
    } finally {
      setPendingAction(null);
    }
  }

  function factionCodeFor(slotIndex: number): string {
    const participant = participantsBySlot.get(slotIndex) ?? null;
    const factionId =
      participant?.factionId ?? armies?.[slotIndex] ?? defaultFactionIdForSlot(slotIndex);
    return getFactionById(factionId)?.code ?? "os";
  }

  const sharePath = invitePath(match);
  const shareUrl = sharePath === null ? null : `${origin}${sharePath}`;
  const isLobby = match.phase === "lobby";
  const isLocked = pendingAction !== null || seatChanges.intents.size > 0 || !isLobby;
  const mapName = mapData?.metadata.name ?? mapEntry?.name ?? `Map ${match.mapId}`;
  const faction = seat ? getFactionById(seat.factionId) : null;
  // With Lab units set, the picture marks where the Labs stand.
  const markedLabs = units.labUnits.length > 0 && mapData ? labTiles(mapData.terrain) : undefined;
  // Units are drawn in the reader's army.
  const unitFactionCode = faction?.code ?? factionCodeFor(0);
  const savingIntent =
    seat !== null && seatChanges.isSaving ? seatChanges.intents.get(seat.slotIndex) : undefined;
  const isCoSaving = savingIntent?.patch.coId !== undefined && savingIntent.error === null;
  const isReadySaving =
    pendingAction === "ready" ||
    (savingIntent?.patch.ready !== undefined &&
      savingIntent.patch.coId === undefined &&
      savingIntent.patch.factionId === undefined);
  // The server closes a lobby its last player leaves.
  const isLastSeat = match.participants.filter((entry) => entry.userId !== null).length === 1;
  const isLeaveLocked = pendingAction !== null || seatChanges.isSaving || !isLobby;

  /**
   * Ready with the commander the seat only shows: save it, then ready. The
   * server unreadies a seat whose commander changes, so these are two writes.
   */
  async function readyWithShownCo(slotIndex: number, coId: number): Promise<void> {
    if (pendingAction !== null || seatChanges.changes.getSnapshot().intents.size > 0) return;
    if (confirmedMatch.phase !== "lobby") return;
    setPendingAction("ready");
    setActionError(null);
    try {
      await mutateMatchFn({
        data: { matchId, action: { action: "updateParticipant", slotIndex, coId, joinSlug } },
      });
      await matchMutation.mutateAsync({
        action: "updateParticipant",
        slotIndex,
        ready: true,
        joinSlug,
      });
    } catch (error) {
      setActionError(error instanceof Error ? error.message : "Lobby update failed.");
    } finally {
      setPendingAction(null);
    }
  }

  const readyKey = (isDock: boolean) =>
    seat ? (
      <Button
        clickAction={() => {
          if (seat.coId === null && shownCoId !== null && !seat.ready) {
            void readyWithShownCo(seat.slotIndex, shownCoId);
            return;
          }
          void submitAction(
            {
              action: "updateParticipant",
              slotIndex: seat.slotIndex,
              ready: !seat.ready,
              joinSlug,
            },
            "ready",
          );
        }}
        isDisabled={isLocked || (shownCoId === null && !seat.ready)}
        isLoading={isReadySaving}
        label={seat.ready ? "Unready" : "Ready"}
        size="lg"
        variant={seat.ready || shownCoId === null ? "secondary" : "primary"}
        css={css.raw(
          isDock && [setupStyles.dockKey, setupStyles.dockKeyMain],
          shownCoId === null && !seat.ready && setupStyles.waitingKey,
        )}
      />
    ) : null;
  // A host alone in the lobby has Close lobby, which is what leaving would do.
  const leaveKey = (isDock: boolean) =>
    seat && !(isHost && isLastSeat) ? (
      <Button
        isDisabled={isLeaveLocked}
        label="Leave"
        onClick={() => setLeavingSlot(seat.slotIndex)}
        size="lg"
        variant="destructive"
        css={css.raw(isDock ? setupStyles.dockKey : undefined)}
      />
    ) : null;
  const firstOpen = openSlots[0];
  // Whoever an invite brings most likely has no account yet. The form it opens
  // has Sign in beside it, and both come back here.
  const claimKey = (isDock: boolean) =>
    session === null ? (
      <RouterButton
        label={firstOpen === undefined ? "Sign in" : "Create account to join"}
        search={firstOpen === undefined ? signInSearch : { ...signInSearch, mode: "register" }}
        size="lg"
        to="/auth"
        variant="primary"
        css={css.raw(isDock ? setupStyles.dockKey : undefined)}
      />
    ) : canClaim && firstOpen !== undefined ? (
      <Button
        isDisabled={isLocked}
        label="Take a seat"
        onClick={() => claim(firstOpen)}
        size="lg"
        variant="primary"
        css={css.raw(isDock ? setupStyles.dockKey : undefined)}
      />
    ) : null;

  const terms = (
    <Terms
      clock={clockTerms(match.settings.clock)}
      funds={match.settings.startingFunds}
      hasFog={match.settings.fogEnabled}
    />
  );

  const banEditKey = (
    <Button
      isDisabled={isLocked}
      isLoading={pendingAction === "bans"}
      aria-label="Edit commanders"
      label="Edit"
      onClick={() => {
        const opened = banDraft(match.settings, match.maxPlayers);
        setBanEdit({ opened, draft: opened });
      }}
      size="sm"
      css={styles.bansEdit}
    />
  );
  const unitEditKey = (
    <Button
      isDisabled={isLocked}
      isLoading={pendingAction === "units"}
      aria-label="Edit units"
      label="Edit"
      onClick={() => setUnitEdit({ opened: units, draft: units })}
      size="sm"
      css={styles.bansEdit}
    />
  );
  const seatNames = slots.map((slotIndex) => participantsBySlot.get(slotIndex)?.userName ?? null);
  // Two armies are the stage itself; a list is for a crowded table, or one player in both seats.
  const isSeatList = match.maxPlayers > 2 || match.settings.hotseatEnabled;
  // The open seat stands on the stage, so its status is only heard there.
  const isStatusShown = isSeatList || openSlots.length === 0;
  const status =
    seat && currentUserId ? <output>{lobbyStatus(match, currentUserId)}</output> : null;
  const fullLine = openSlots.length === 0 ? "Every seat is taken" : null;
  const pickFaction = (slotIndex: number) =>
    pendingAction === null && isLobby && participantsBySlot.get(slotIndex)?.ready === false
      ? (factionId: number) =>
          submitAction({ action: "updateParticipant", slotIndex, factionId, joinSlug }, "faction")
      : undefined;

  // Without a seat, the viewer stands on the open one, facing whoever is
  // there; with none open, they look over the first player's shoulder.
  const nearSlot = seat?.slotIndex ?? firstOpen ?? 0;
  const farSlot =
    seat === null && firstOpen !== undefined
      ? (match.participants[0]?.slotIndex ?? (nearSlot + 1) % match.maxPlayers)
      : (nearSlot + 1) % match.maxPlayers;
  const farPlayer = participantsBySlot.get(farSlot);
  const nearPlayer = seat ? undefined : participantsBySlot.get(nearSlot);
  const armyAt = (slotIndex: number) => ({
    coKey: getCoById(participantsBySlot.get(slotIndex)?.coId ?? null)?.key ?? null,
    factionCode: factionCodeFor(slotIndex),
  });

  const battlefield = (
    <BattlefieldPicture mapId={match.mapId} marked={markedLabs} revision={match.mapRevision} />
  );

  return (
    <Stack gap="0">
      <SetupStage
        back={
          <>
            <BackLink label="Lobbies" to="/matches" />
            {!isLobby ? null : isHost ? (
              <Button
                isDisabled={isLeaveLocked}
                isLoading={pendingAction === "close"}
                label="Close lobby"
                onClick={() => setIsCloseOpen(true)}
              />
            ) : actor?.can({ match: ["void"] }) ? (
              <CloseLobbyKey matchId={matchId} />
            ) : null}
          </>
        }
        far={{
          ...armyAt(farSlot),
          name: farPlayer?.userName ?? "Open seat",
          userId: farPlayer?.userId ?? null,
          under: (
            <Others
              armies={slots
                .filter((slotIndex) => slotIndex !== nearSlot && slotIndex !== farSlot)
                .map(armyAt)}
            />
          ),
        }}
        keys={
          seat && isLobby ? (
            <>
              {leaveKey(false)}
              {readyKey(false)}
            </>
          ) : isLobby ? (
            claimKey(false)
          ) : null
        }
        line={
          // It changes without the viewer acting, so it is announced.
          isStatusShown && isLobby ? (status ?? fullLine) : null
        }
        mapId={match.mapId}
        near={
          seat
            ? {
                coKey: getCoById(shownCoId)?.key ?? null,
                factionCode: faction?.code ?? null,
                isAwaited: needsOpeningCo && openingCo === undefined,
              }
            : armyAt(nearSlot)
        }
        facts={
          <>
            {mapName !== match.name ? <span>{mapName}</span> : null}
            {viewerTeam !== null ? <TeamTag isMine size={18} team={viewerTeam} /> : null}
            {nearPlayer ? (
              <HStack align="center" gap="1.5" as="span">
                <FactionLogo factionCode={factionCodeFor(nearSlot)} isLabelHidden size={14} />
                {nearPlayer.userId ? (
                  <PlayerLink userId={nearPlayer.userId}>{nearPlayer.userName}</PlayerLink>
                ) : (
                  <span>{nearPlayer.userName}</span>
                )}
              </HStack>
            ) : null}
            {seat ? <span>You move {ordinal(seat.slotIndex + 1)}</span> : null}
            {seat && faction && !isSeatList ? (
              <span className={css(styles.armyKey)}>
                <FactionCrest
                  factionCode={faction.code}
                  onChange={pickFaction(seat.slotIndex)}
                  size={14}
                />
              </span>
            ) : null}
            {terms}
            {match.settings.hotseatEnabled ? <span>Hotseat</span> : null}
            {isStatusShown ? null : <VisuallyHidden>{status}</VisuallyHidden>}
          </>
        }
        revision={match.mapRevision}
        title={match.name}
      />
      <Page>
        {/* A failed action is urgent, so it is an alert, spoken once. */}
        {actionError ? <Banner title={actionError} /> : null}
        {/* These arrive without the viewer acting, now that the record is
          polled, so they are announced rather than only drawn. */}
        <output className={css(styles.output)}>
          {seatError ? (
            <Banner
              action={
                <Button
                  isDisabled={seatChanges.isSaving || !isLobby}
                  label="Retry"
                  onClick={() => seatChanges.changes.retry()}
                  size="sm"
                />
              }
              title="Your choice was not saved"
            />
          ) : null}
          {match.phase === "starting" ? (
            <Banner status="info" title="Everyone is ready. The match is starting" />
          ) : null}
          {match.phase === "active" ? (
            <Banner
              action={
                <RouterButton
                  label="Open"
                  params={{ matchId }}
                  search={joinSlug ? { join: joinSlug } : {}}
                  size="sm"
                  to="/matches/$matchId"
                />
              }
              status="info"
              title="The match has started"
            />
          ) : null}
        </output>
        {mapQuery.isError || mapEntryQuery.isError ? (
          <Banner
            action={
              <Button
                clickAction={() => {
                  void mapQuery.refetch();
                  void mapEntryQuery.refetch();
                }}
                isLoading={mapQuery.isFetching || mapEntryQuery.isFetching}
                label="Retry"
                size="sm"
              />
            }
            status="warning"
            title="The map could not be read"
          />
        ) : null}

        <div className={css({ display: "flex", flexDirection: "column" }, setupStyles.grid)}>
          <div className={css({ display: "flex", flexDirection: "column" }, setupStyles.side)}>
            {/* On a phone the seats come before the pick: who is here, the link
              that brings a friend, and the bans and sides a pick answers to. */}
            <div className={css(styles.seats)}>
              <Sheet aria-label="Seats">
                {isSeatList ? (
                  <>
                    <SheetHead>
                      <div className={css(styles.seatsTitle)}>
                        <h2 className={css({ textStyle: "h3" })}>Seats</h2>
                        {isTeamMatch ? <TeamShape teams={teams} css={styles.shape} /> : null}
                      </div>
                      <span className={css(styles.seatCount)}>
                        {match.participants.length} / {match.maxPlayers}
                      </span>
                    </SheetHead>
                    <SheetRows>
                      {slots.map((slotIndex) => {
                        const participant = participantsBySlot.get(slotIndex) ?? null;
                        const isMine = ownedSlots.includes(slotIndex);
                        return (
                          <SheetRow key={slotIndex}>
                            <SeatLine
                              canClaim={canClaim && !isLocked}
                              factionCode={factionCodeFor(slotIndex)}
                              isActive={isMine && ownedSlots.length > 1 && seatSlot === slotIndex}
                              isMine={isMine}
                              onChoose={
                                isMine && ownedSlots.length > 1
                                  ? () => setActiveSlot(slotIndex)
                                  : undefined
                              }
                              onClaim={() => claim(slotIndex)}
                              onFactionChange={isMine ? pickFaction(slotIndex) : undefined}
                              participant={
                                participant && seat?.slotIndex === slotIndex
                                  ? { ...participant, coId: shownCoId }
                                  : participant
                              }
                              slotIndex={slotIndex}
                              team={
                                !isTeamMatch ? null : isHost ? (
                                  <TeamKey
                                    factionCodes={slots.map(factionCodeFor)}
                                    isDisabled={isLocked}
                                    onChange={(team) =>
                                      void submitAction(
                                        { action: "setTeam", slotIndex, team },
                                        "team",
                                      )
                                    }
                                    slotIndex={slotIndex}
                                    teams={teams}
                                    viewerTeam={viewerTeam}
                                  />
                                ) : (
                                  <TeamTag
                                    isMine={teams[slotIndex] === viewerTeam}
                                    team={teams[slotIndex]!}
                                  />
                                )
                              }
                            />
                          </SheetRow>
                        );
                      })}
                    </SheetRows>
                  </>
                ) : null}
                <div className={css(styles.bans)}>
                  <Restrictions
                    commanderKey={canEditBans ? banEditKey : null}
                    factionCodes={slots.map(factionCodeFor)}
                    lists={match.settings}
                    teams={teams}
                    tierList={tierList}
                    unitFactionCode={unitFactionCode}
                    unitKey={canEditUnits ? unitEditKey : null}
                    units={units}
                    viewerSlots={ownedSlots}
                    viewerTeam={viewerTeam}
                  />
                </div>
                {shareUrl ? (
                  <SheetFoot>
                    <span className={css(styles.share)}>
                      <IconLink size={16} className={css(styles.shareIcon)} />
                      <span className={css(styles.shareUrl)}>{shareUrl}</span>
                    </span>
                    <CopyLinkKey url={shareUrl} />
                  </SheetFoot>
                ) : null}
              </Sheet>
            </div>

            {seat ? (
              <div className={css({ display: "flex", flexDirection: "column" }, setupStyles.after)}>
                {battlefield}
              </div>
            ) : null}
          </div>

          {seat ? (
            <div className={css({ display: "flex", flexDirection: "column" }, setupStyles.picker)}>
              <Sheet aria-label="Commander">
                <TierPicker
                  bannedCoIds={bannedCoIds}
                  chosenCoId={shownCoId}
                  factionCode={faction?.code ?? null}
                  isDisabled={seat.ready || pendingAction !== null || !isLobby || isCoSaving}
                  mode="pick"
                  onPick={(coId) =>
                    void submitAction(
                      { action: "updateParticipant", slotIndex: seat.slotIndex, coId, joinSlug },
                      "co",
                    )
                  }
                  tierList={tierList}
                />
              </Sheet>
            </div>
          ) : (
            <div className={css({ display: "flex", flexDirection: "column" }, setupStyles.after)}>
              {battlefield}
            </div>
          )}
        </div>

        {seat && isLobby ? (
          <TaskDock
            keys={
              <>
                {leaveKey(true)}
                {readyKey(true)}
              </>
            }
            label="Your seat"
            line={isStatusShown ? status : null}
          />
        ) : !seat && isLobby && claimKey(true) ? (
          <TaskDock keys={claimKey(true)} label="Take a seat" line={fullLine} />
        ) : null}

        <ModalSheet
          isOpen={banEdit !== null}
          onOpenChange={(isOpen) => {
            if (isOpen || banEdit === null) return;
            setBanEdit(null);
            void saveSeatBans(banEdit.opened, banEdit.draft, "bans", (coIds) => ({ coIds }));
          }}
          title="Commanders"
          width={1080}
        >
          {banEdit ? (
            <BanEditor
              draft={banEdit.draft}
              factionCodes={slots.map(factionCodeFor)}
              isAllLocked
              lockedSlots={lockedBanSlots}
              names={seatNames}
              onChange={(draft) => setBanEdit({ ...banEdit, draft })}
              teams={teams}
              tierList={tierList}
            />
          ) : null}
        </ModalSheet>

        <ModalSheet
          isOpen={unitEdit !== null}
          onOpenChange={(isOpen) => {
            if (isOpen || unitEdit === null) return;
            setUnitEdit(null);
            void saveSeatBans(unitEdit.opened.bans, unitEdit.draft.bans, "units", (unitBans) => ({
              unitBans,
            }));
          }}
          title="Units"
          width={760}
        >
          {unitEdit ? (
            <UnitBanEditor
              factionCode={unitFactionCode}
              factionCodes={slots.map(factionCodeFor)}
              isAllLocked
              lockedSlots={lockedBanSlots}
              names={seatNames}
              onChange={(draft) => setUnitEdit({ ...unitEdit, draft })}
              rules={unitEdit.draft}
              teams={teams}
            />
          ) : null}
        </ModalSheet>

        <ModalSheet
          footer={
            <>
              <Button label="Keep seat" onClick={() => setLeavingSlot(null)} />
              <Button
                label="Leave"
                onClick={() => {
                  const slotIndex = leavingSlot;
                  setLeavingSlot(null);
                  if (slotIndex !== null)
                    void submitAction({ action: "leave", slotIndex, joinSlug }, "leave");
                }}
                variant="destructive"
                css={styles.armed}
              />
            </>
          }
          isOpen={leavingSlot !== null}
          onOpenChange={(isOpen) => {
            if (!isOpen) setLeavingSlot(null);
          }}
          purpose="form"
          title={isLastSeat ? "Leave and close the lobby?" : "Leave this seat?"}
        >
          <p className={css({ textStyle: "body", color: "text.secondary" }, styles.modalBody)}>
            {isLastSeat ? "No other player is seated here." : "Someone else may take it."}
          </p>
        </ModalSheet>

        <ModalSheet
          footer={
            <>
              <Button label="Keep it open" onClick={() => setIsCloseOpen(false)} />
              <Button
                label="Close lobby"
                onClick={() => {
                  setIsCloseOpen(false);
                  void submitAction({ action: "close" }, "close");
                }}
                variant="destructive"
                css={styles.armed}
              />
            </>
          }
          isOpen={isCloseOpen}
          onOpenChange={setIsCloseOpen}
          purpose="form"
          title="Close this lobby?"
        >
          <p className={css({ textStyle: "body", color: "text.secondary" }, styles.modalBody)}>
            Nobody can join or start it after that.
          </p>
        </ModalSheet>
      </Page>
    </Stack>
  );
}

/** The viewer's own crest is where the army is chosen. */
function SeatLine({
  canClaim,
  factionCode,
  isActive,
  isMine,
  onChoose,
  onClaim,
  onFactionChange,
  participant,
  slotIndex,
  team,
}: {
  canClaim: boolean;
  factionCode: string;
  isActive: boolean;
  isMine: boolean;
  /** Present on a hotseat player's own seats: brief and pick for this one. */
  onChoose?: () => void;
  onClaim: () => void;
  onFactionChange?: (factionId: number) => void | Promise<void>;
  participant: MatchParticipantSnapshot | null;
  slotIndex: number;
  /** The seat's side: the host's key, or its tag. Null in a free-for-all. */
  team: ReactNode;
}) {
  const who = participant ? (
    <span className={css({ display: "flex" }, styles.who)}>
      {participant.isCoSealed || participant.coId !== null || participant.userId !== null ? (
        <SeatFace coId={participant.coId} factionCode={factionCode} />
      ) : null}
      {participant.userId !== null ? (
        <PlayerLink userId={participant.userId}>
          <b className={css(styles.name)}>{participant.userName}</b>
        </PlayerLink>
      ) : (
        <b className={css(styles.name)}>{participant.userName}</b>
      )}
      {isMine ? <YouChip /> : null}
    </span>
  ) : (
    <span className={css({ display: "flex" }, styles.who)}>
      <CoFace factionCode={factionCode} isOpenSeat />
      <span className={css(styles.open)}>Open</span>
    </span>
  );

  return (
    <div
      className={css(styles.seat, team !== null && styles.seatTeams, isActive && styles.seatActive)}
    >
      <span className={css(styles.number)}>{slotIndex + 1}</span>
      <span className={css(styles.crest)}>
        {onFactionChange ? (
          <FactionCrest factionCode={factionCode} onChange={onFactionChange} size={14} />
        ) : (
          <FactionLogo factionCode={factionCode} size={14} />
        )}
      </span>
      {onChoose ? (
        <button
          aria-pressed={isActive}
          onClick={onChoose}
          type="button"
          className={css(styles.choose)}
        >
          {who}
        </button>
      ) : (
        who
      )}
      <span className={css(styles.state)}>
        {participant === null ? (
          canClaim ? (
            <Button label={`Claim seat ${slotIndex + 1}`} onClick={onClaim} size="sm">
              Claim
            </Button>
          ) : null
        ) : participant.ready ? (
          // Beside a team key the check alone says it; its name stays Ready.
          <span
            aria-label={team !== null ? "Ready" : undefined}
            role={team !== null ? "img" : undefined}
            className={css(styles.ready)}
          >
            <IconCheck size={16} />
            {team !== null ? null : "Ready"}
          </span>
        ) : null}
      </span>
      {team}
    </div>
  );
}

function CopyLinkKey({ url }: { url: string }) {
  const [isCopied, setIsCopied] = useState(false);
  useEffect(() => {
    if (!isCopied) return;
    const timer = setTimeout(() => setIsCopied(false), 2000);
    return () => clearTimeout(timer);
  }, [isCopied]);
  return (
    <Button
      clickAction={async () => {
        await navigator.clipboard.writeText(url);
        setIsCopied(true);
      }}
      label={isCopied ? "Copied" : "Copy link"}
      size="sm"
    />
  );
}

const styles = {
  // One column for every seat: a plain crest sits where a crest key draws its
  // own, inside the key's border and padding.
  crest: css.raw({
    display: "flex",
    paddingInlineStart: "[7px]",
    "&:has(button)": { paddingInlineStart: "0" },
  }),
  output: css.raw({
    display: "grid",
    gap: "3",
    // Empty, it must stay to be announced, but not hold a gap of the page's.
    marginBlockStart: { _empty: "[-24px]" },
  }),
  seatCount: css.raw({
    textStyle: "figure",
    color: "text.secondary",
    fontSize: "13",
    fontWeight: "600",
  }),
  seat: css.raw({
    flexDirection: "column",
    display: "grid",
    gridTemplateColumns: "16px 44px minmax(0, 1fr) auto",
    alignItems: "center",
    gap: "3",
    minBlockSize: "56px",
    paddingBlock: "2",
    paddingInline: { base: "5", _phone: "4" },
  }),
  seatTeams: css.raw({ gridTemplateColumns: "16px 44px minmax(0, 1fr) auto auto" }),
  seats: css.raw({ display: "flex", flexDirection: "column", order: { _phone: "1" } }),
  seatsTitle: css.raw({ display: "flex", alignItems: "baseline", gap: "2.5" }),
  shape: css.raw({ color: "text", fontSize: "14", fontWeight: "700" }),
  bans: css.raw({
    flexDirection: "column",
    display: "grid",
    gap: "2.5",
    paddingBlock: "3.5",
    paddingInline: { base: "5", _phone: "4" },
    borderBlockStartColor: "rule",
    borderBlockStartStyle: "solid",
    borderBlockStartWidth: "1px",
  }),
  bansEdit: css.raw({ minBlockSize: { _phone: "44px" } }),
  seatActive: css.raw({ backgroundColor: "mark.wash" }),
  number: css.raw({ textStyle: "figure", color: "text.tertiary", fontSize: "13" }),
  who: css.raw({ display: "inline-flex", alignItems: "center", gap: "2", minInlineSize: "0" }),
  choose: css.raw({
    display: "flex",
    minInlineSize: "0",
    minBlockSize: "44px",
    padding: "0",
    borderStyle: "none",
    backgroundColor: "transparent",
    color: "inherit",
    font: "inherit",
    textAlign: "start",
    cursor: "pointer",
  }),
  name: css.raw({
    display: "block",
    minInlineSize: "0",
    overflow: "hidden",
    textOverflow: "ellipsis",
    whiteSpace: "nowrap",
  }),
  open: css.raw({ color: "text.secondary" }),
  state: css.raw({ display: "inline-flex", justifyContent: "flex-end" }),
  ready: css.raw({
    display: "inline-flex",
    alignItems: "center",
    gap: "1",
    color: "ok",
    fontSize: "13.5",
    fontWeight: "650",
  }),
  share: css.raw({
    display: "inline-flex",
    alignItems: "center",
    gap: "2",
    flexGrow: "1",
    flexBasis: "0",
    minInlineSize: "0",
  }),
  shareIcon: css.raw({ flexShrink: "0", color: "text.secondary" }),
  shareUrl: css.raw({
    textStyle: "figure",
    overflow: "hidden",
    textOverflow: "ellipsis",
    color: "text.secondary",
  }),
  armyKey: css.raw({ display: "flex", backgroundColor: "ink.900", color: "text" }),
  modalBody: css.raw({ paddingBlock: "4", paddingInline: "[22px]" }),
  armed: css.raw({
    backgroundColor: { base: "danger", _hover: "danger", _active: "danger" },
    borderColor: "danger",
    color: "mark.on",
  }),
};
