import { useAnnounce } from "#/ui/announce.ts";
import { NumberInput } from "#/ui/NumberInput.tsx";
import { Switch } from "#/ui/Switch.tsx";
import { TextInput } from "#/ui/TextInput.tsx";
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { useEffect, useMemo, useRef, useState, type RefObject } from "react";
import { useAppSession } from "#/auth/useAppSession.ts";
import { useSignInSearch } from "#/auth/useSignInSearch.ts";
import { getCoById } from "#/co_roster.ts";
import { coTierListFor } from "#/co_tiers.ts";
import { UiSprite } from "#/components/UiSprite.tsx";
import { defaultFactionIdForSlot, factions, getFactionById } from "#/factions.ts";
import { seatArmies } from "#/matches/seat_armies.ts";
import { MapFilterBar } from "#/maps/components/MapFilterBar.tsx";
import {
  MapCardGrid,
  MapLoadingPlate,
  MapSelectPlate,
  mapFacts,
} from "#/maps/components/MapPlate.tsx";
import { MapRankMedal } from "#/maps/components/MapRankMedal.tsx";
import { MAP_BOARD_LOADING_PLATES, useMapBoardSummary } from "#/maps/map_board.ts";
import { countMapCatalogFilters } from "#/maps/map_taxonomy.ts";
import { importFailureMessage } from "#/maps/map_import.ts";
import { importAwbwMapFn } from "#/maps/maps.functions.ts";
import { mapKeys } from "#/maps/maps.keys.ts";
import {
  mapCatalogQueryOptions,
  mapQueryOptions,
  mapRevisionQueryOptions,
} from "#/maps/maps.queries.ts";
import type { MapCatalogEntry, MapCatalogFilter } from "#/maps/schemas.ts";
import { aiSeatName } from "#/matches/ai_profiles.ts";
import { storedSeats, type BanDraft } from "#/matches/ban_lists.ts";
import { banDraft } from "#/matches/co_bans.ts";
import { ClockSettings, validateClock } from "#/matches/components/ClockSettings.tsx";
import { Restrictions } from "#/matches/components/Restrictions.tsx";
import { BanEditor } from "#/matches/components/SeatBans.tsx";
import { LabUnitEditor, UnitBanEditor } from "#/matches/components/UnitRules.tsx";
import { TeamShape } from "#/matches/components/Teams.tsx";
import { NO_AI_SEATS, SeatRoster } from "#/matches/components/SeatRoster.tsx";
import { createMatchFn, mutateMatchFn } from "#/matches/matches.functions.ts";
import { invalidateMatchLists } from "#/matches/matches.keys.ts";
import {
  defaultMatchClock,
  MATCH_NAME_MAX,
  MAX_STARTING_FUNDS,
  type AiProfileId,
  type MatchClock,
} from "#/matches/schemas.ts";
import { humanTextProblem, normalizeHumanText } from "#/utils/human_text.ts";
import { splitTeams } from "#/matches/teams.ts";
import {
  labTiles,
  NO_UNIT_RULES,
  unitRules,
  unitRulesForMap,
  type UnitRules,
} from "#/matches/unit_rules.ts";
import { FrontLine } from "#/play/FrontLine.tsx";
import { MatchThumb } from "#/play/MatchThumb.tsx";
import { setupStyles } from "#/play/setup.tsx";
import { TaskDock } from "#/play/TaskDock.tsx";
import { armyGround } from "#/ui/army.ts";
import { Button } from "#/ui/Button.tsx";
import { quietKey } from "#/ui/quietKey.ts";
import { useOpeningCo } from "#/play/opening_co.ts";
import { RouterButton } from "#/ui/links.tsx";
import { Banner } from "#/ui/Banner.tsx";
import { EmptySheet } from "#/ui/EmptySheet.tsx";
import { IconBack, IconCheck, IconFog, IconLock, IconNext, IconOpenSeat } from "#/ui/icons.tsx";
import { ModalSheet } from "#/ui/ModalSheet.tsx";
import { Page } from "#/ui/Page.tsx";
import { onRadioGroupKeyDown } from "#/ui/radioGroup.ts";
import { Sheet, SheetBody, SheetFoot } from "#/ui/Sheet.tsx";
import { css } from "#styled/css";
import { Stack } from "#styled/jsx";

/** How long the board waits after a keystroke before it searches. */
const SEARCH_DEBOUNCE_MS = 250;

/** A board nothing has been asked of yet. Held still so state stays stable. */
const NO_MAP_FILTERS: Required<MapCatalogFilter> = { playerCounts: [], ranks: [], tags: [] };

/** A match that takes no CO away. */
const NO_BANS: BanDraft = { all: [], seats: [] };

export function NewMatchPage({
  chosenCpu,
  chosenMapId,
}: {
  /** Seated across from the host until they choose another map or seat. */
  chosenCpu?: AiProfileId;
  chosenMapId?: string;
}) {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const session = useAppSession();
  const signInSearch = useSignInSearch();

  const [searchInput, setSearchInput] = useState("");
  const [search, setSearch] = useState("");
  const [filters, setFilters] = useState<Required<MapCatalogFilter>>(NO_MAP_FILTERS);
  // The map the player chose. Until they choose, the form stands on a default.
  const [pickedMap, setPickedMap] = useState<MapCatalogEntry | null>(null);
  const [isPickerOpen, setIsPickerOpen] = useState(false);
  const [restricting, setRestricting] = useState<"commanders" | "units" | "labs" | null>(null);
  const nameRef = useRef<HTMLInputElement>(null);
  const fundsRef = useRef<HTMLInputElement>(null);

  // The name the player wrote; null while the name follows the map.
  const [ownName, setOwnName] = useState<string | null>(null);
  const [fogEnabled, setFogEnabled] = useState(false);
  const [startingFunds, setStartingFunds] = useState(1000);
  const [isPrivate, setIsPrivate] = useState(false);
  const [hotseatEnabled, setHotseatEnabled] = useState(false);
  const [clock, setClock] = useState<MatchClock>(defaultMatchClock);
  // All, and each seat's own bans by slot index.
  const [bans, setBans] = useState<BanDraft>(NO_BANS);
  const [units, setUnits] = useState<UnitRules>(NO_UNIT_RULES);
  // Each seat's side by slot index; null in a free-for-all.
  const [teams, setTeams] = useState<readonly number[] | null>(null);
  // The opponent in each seat, by slot index. A seat with no entry is open.
  const [aiSeats, setAiSeats] = useState<ReadonlyMap<number, AiProfileId>>(
    chosenCpu ? () => new Map([[1, chosenCpu]]) : NO_AI_SEATS,
  );
  const [hostSlot, setHostSlot] = useState(0);
  // Each seat's army once the host has picked one; null while every seat
  // keeps the map's.
  const [pickedArmies, setPickedArmies] = useState<readonly number[] | null>(null);
  const [createError, setCreateError] = useState<string | null>(null);

  useEffect(() => {
    const timer = setTimeout(() => setSearch(searchInput), SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [searchInput]);

  const catalogQuery = useInfiniteQuery(mapCatalogQueryOptions(search, filters));
  const catalogMaps = useMemo(
    () =>
      catalogQuery.data?.pages.flatMap((page) => page.maps.filter((map) => map.playerCount >= 2)) ??
      [],
    [catalogQuery.data],
  );
  const filterCount = countMapCatalogFilters(filters);
  // The board is narrowed when a search or a filter is on it, which is what
  // separates "nothing matches" from "the catalog is empty".
  const isNarrowed = search.trim().length > 0 || filterCount > 0;

  // A map chosen on its own page arrives in the address. It is read on its
  // own rather than waited for on the board, because the board is paged and
  // the map may be twenty cards down it.
  const chosenMapQuery = useQuery({
    ...mapQueryOptions(chosenMapId ?? ""),
    enabled: chosenMapId !== undefined,
  });
  const handedOverMap =
    chosenMapQuery.data && chosenMapQuery.data.playerCount >= 2 ? chosenMapQuery.data : null;

  function chooseMap(map: MapCatalogEntry): void {
    setPickedMap(map);
    setCreateError(null);
    // The roster is about one map's seats. Another map has its own, and
    // carrying a seat over would put an opponent in a slot nobody chose.
    setAiSeats(NO_AI_SEATS);
    setHostSlot(0);
    setPickedArmies(null);
    setTeams(null);
    setBans((current) => ({ all: current.all, seats: [] }));
    setUnits((current) => ({ ...current, bans: { all: current.bans.all, seats: [] } }));
    // A name the player cleared follows the map again.
    if (!ownName?.trim()) setOwnName(null);
  }

  // The form always has a map, from the first paint (the route loads both):
  // the one handed over from its page, or else the first card on the board.
  // It is derived rather than set after mount, so the seats and the dock are
  // drawn with the page instead of a moment after it.
  const firstMap = catalogMaps[0] ?? null;
  const isWaitingForHandOver = chosenMapId !== undefined && chosenMapQuery.isPending;
  const [defaultMap, setDefaultMap] = useState<MapCatalogEntry | null>(null);
  const fallbackMap = isWaitingForHandOver
    ? null
    : (handedOverMap ?? (isNarrowed ? null : firstMap));
  // The default holds once found, so a search that narrows the board does not
  // take away the map the form was standing on.
  if (defaultMap === null && fallbackMap !== null) setDefaultMap(fallbackMap);
  const selectedMap = pickedMap ?? defaultMap ?? fallbackMap;
  const matchName = ownName ?? selectedMap?.name ?? "";
  // An empty name is only a problem once the lobby is opened.
  const normalizedName = normalizeHumanText(matchName);
  const nameProblem =
    normalizedName.length === 0 ? null : humanTextProblem(normalizedName, { max: MATCH_NAME_MAX });

  const createMatchMutation = useMutation({ mutationFn: createMatchFn });
  const { data: revision } = useQuery({
    ...mapRevisionQueryOptions(selectedMap?.mapId ?? "", selectedMap?.revision ?? 0),
    enabled: selectedMap !== null,
  });
  // Unknown (null) until the map's terrain arrives.
  const hasLab = revision ? labTiles(revision.terrain).length > 0 : null;
  // A map with no Lab turns Lab units into bans, at once and for good: going
  // back to a map with a Lab restores nothing the host cannot see.
  if (hasLab === false && units.labUnits.length > 0) setUnits(unitRulesForMap(units, false));
  const mapArmies =
    revision?.slotFactionIds ??
    Array.from({ length: selectedMap?.playerCount ?? 0 }, (_, slotIndex) =>
      defaultFactionIdForSlot(slotIndex),
    );
  // The host and the CPU seats hold their armies; an open seat shows the army
  // the lobby will give whoever claims it.
  const armiesFor = (mapArmies: readonly number[]) =>
    seatArmies(
      mapArmies,
      new Map(
        [hostSlot, ...aiSeats.keys()].map((slotIndex) => [
          slotIndex,
          (pickedArmies ?? mapArmies)[slotIndex]!,
        ]),
      ),
      factions.map((faction) => faction.id),
    );
  const shownArmies = armiesFor(mapArmies);
  // Taking an army another seat holds trades: that seat gets the army the
  // host had.
  function pickArmy(factionId: number): void {
    const next = [...shownArmies];
    const holder = next.indexOf(factionId);
    if (holder !== -1) next[holder] = next[hostSlot]!;
    next[hostSlot] = factionId;
    setPickedArmies(next);
  }

  async function handleImported(map: MapCatalogEntry): Promise<void> {
    await queryClient.invalidateQueries({ queryKey: mapKeys.all });
    chooseMap(map);
    setSearchInput("");
    setFilters(NO_MAP_FILTERS);
  }

  async function handleCreateLobby(): Promise<void> {
    if (!session || !selectedMap) return;
    if (!Number.isSafeInteger(startingFunds) || startingFunds < 0) {
      setCreateError("Starting funds must be a whole number, zero or above.");
      return;
    }
    if (startingFunds > MAX_STARTING_FUNDS) {
      setCreateError(`Starting funds are at most ${MAX_STARTING_FUNDS.toLocaleString("en-US")}.`);
      return;
    }
    if (!normalizedName) {
      setCreateError("Name the match before it opens.");
      return;
    }
    if (nameProblem) {
      setCreateError(`The match name needs a fix: ${nameProblem.toLowerCase()}.`);
      return;
    }
    const clockError = validateClock(clock);
    if (clockError) {
      setCreateError(clockError);
      return;
    }

    setCreateError(null);
    try {
      const chosenRevision = await queryClient.fetchQuery(
        mapRevisionQueryOptions(selectedMap.mapId, selectedMap.revision),
      );
      const armies = armiesFor(chosenRevision.slotFactionIds);
      const chosenUnits = unitRulesForMap(shownUnits, labTiles(chosenRevision.terrain).length > 0);
      const match = await createMatchMutation.mutateAsync({
        data: {
          name: normalizedName,
          map: { mapId: selectedMap.mapId, revision: selectedMap.revision },
          isPrivate,
          settings: {
            fogEnabled,
            startingFunds,
            hotseatEnabled,
            bannedCoIds: bans.all,
            seatBannedCoIds: storedSeats(draft.seats),
            teams: teams ? [...teams] : undefined,
            unitBans: chosenUnits.bans.all,
            seatUnitBans: storedSeats(chosenUnits.bans.seats),
            labUnits: [...chosenUnits.labUnits],
            clock,
          },
          aiSeats: [...aiSeats].map(([slotIndex, profileId]) => ({
            slotIndex,
            profileId,
            factionId: armies[slotIndex],
          })),
        },
      });
      // The host takes the seat the roster gave them. Should taking it fail,
      // the lobby still offers the seat, so the match is opened either way.
      await mutateMatchFn({
        data: {
          matchId: match.matchId,
          action: {
            action: "join",
            slotIndex: hostSlot,
            factionId: armies[hostSlot]!,
            joinSlug: match.joinSlug,
          },
        },
      }).catch(() => undefined);
      await invalidateMatchLists(queryClient);
      await navigate({ to: "/matches/$matchId", params: { matchId: match.matchId } });
    } catch (error) {
      setCreateError(error instanceof Error ? error.message : "The lobby could not be opened.");
    }
  }

  const isBoardEmpty = !catalogQuery.isPending && !catalogQuery.isError && catalogMaps.length === 0;
  const summary = useMapBoardSummary({
    count: catalogMaps.length,
    filters,
    hasMore: catalogQuery.hasNextPage,
    isError: catalogQuery.isError,
    isPending: catalogQuery.isPending,
    search,
  });
  const isSignedIn = session !== null;
  const seatCount = selectedMap?.playerCount ?? 0;
  const draft = banDraft({ bannedCoIds: bans.all, seatBannedCoIds: bans.seats }, seatCount);
  const shownUnits = unitRules(
    { unitBans: units.bans.all, seatUnitBans: units.bans.seats, labUnits: units.labUnits },
    seatCount,
  );
  const lists = { bannedCoIds: draft.all, seatBannedCoIds: draft.seats };
  const shownFactionCodes = shownArmies.map((factionId) => getFactionById(factionId)?.code ?? "os");
  const seatNames = shownFactionCodes.map((_, slotIndex) => {
    if (slotIndex === hostSlot) return session?.user.name ?? "You";
    const profileId = aiSeats.get(slotIndex);
    return profileId ? aiSeatName(profileId) : null;
  });
  const tierList = coTierListFor({ fogEnabled, playerCount: selectedMap?.playerCount ?? 2 });
  const hostFactionCode = shownFactionCodes[hostSlot] ?? "os";
  const filterBar = (
    <MapFilterBar
      filterCount={filterCount}
      filters={filters}
      onFiltersChange={setFilters}
      onSearchChange={setSearchInput}
      search={searchInput}
      summary={summary}
    />
  );
  const emptyBoard = isBoardEmpty ? (
    <EmptyBoard
      filterCount={filterCount}
      isNarrowed={isNarrowed}
      isSignedIn={isSignedIn}
      onClearFilters={() => setFilters(NO_MAP_FILTERS)}
      onImported={handleImported}
    />
  ) : null;
  const catalogError = catalogQuery.isError ? (
    <Banner onRetry={() => catalogQuery.refetch()} title="The map catalog could not be read" />
  ) : null;
  const moreMaps = catalogQuery.hasNextPage ? (
    <Button
      clickAction={async () => {
        await catalogQuery.fetchNextPage();
      }}
      isLoading={catalogQuery.isFetchingNextPage}
      label="More maps"
    />
  ) : null;

  // Who the host will open on in the lobby.
  const openingCo = useOpeningCo({ bannedCoIds: new Set(bans.all), isEnabled: isSignedIn });

  const createKey = (isDock: boolean) =>
    isSignedIn ? (
      <Button
        clickAction={handleCreateLobby}
        isDisabled={createMatchMutation.isPending || selectedMap === null}
        isLoading={createMatchMutation.isPending}
        label="Create lobby"
        size="lg"
        variant="primary"
        css={css.raw(isDock ? setupStyles.dockKey : undefined)}
      />
    ) : (
      <RouterButton
        label="Sign in"
        search={signInSearch}
        size="lg"
        to="/auth"
        variant="primary"
        css={css.raw(isDock ? setupStyles.dockKey : undefined)}
      />
    );

  function changeUnits(next: UnitRules): void {
    setCreateError(null);
    setUnits(next);
  }

  // A search left behind would narrow what the arrows turn through, unseen.
  function closePicker(): void {
    setIsPickerOpen(false);
    setSearchInput("");
    setFilters(NO_MAP_FILTERS);
  }

  function turnMap(by: number): void {
    const at = catalogMaps.findIndex((map) => map.mapId === selectedMap?.mapId);
    const count = catalogMaps.length;
    // From a map the board does not list, the way on is its first, or its last.
    const next = catalogMaps[((at < 0 && by > 0 ? -1 : Math.max(at, 0)) + by + count) % count];
    if (next) chooseMap(next);
  }

  // The next seat after the host's is the one across the map.
  const farSlot = seatCount > 1 ? (hostSlot + 1) % seatCount : null;
  const farProfile = farSlot === null ? undefined : aiSeats.get(farSlot);

  return (
    <Stack gap="0">
      <FrontLine
        call={
          <div className={css(styles.stageMap)}>
            <Button
              icon={<IconBack />}
              isDisabled={catalogMaps.length < 2}
              isIconOnly
              label="Previous map"
              onClick={() => turnMap(-1)}
              css={quietKey.outline}
            />
            <button
              aria-haspopup="dialog"
              aria-label={selectedMap ? `Map: ${selectedMap.name}. Change map` : "Choose a map"}
              onClick={() => setIsPickerOpen(true)}
              type="button"
              className={css(styles.stageMapName)}
            >
              {selectedMap?.name ?? "Choose a map"}
            </button>
            <Button
              icon={<IconNext />}
              isDisabled={catalogMaps.length < 2}
              isIconOnly
              label="Next map"
              onClick={() => turnMap(1)}
              css={quietKey.outline}
            />
          </div>
        }
        far={
          selectedMap && farSlot !== null
            ? {
                coKey: null,
                factionCode: shownFactionCodes[farSlot] ?? null,
                name: farProfile ? aiSeatName(farProfile) : "Open seat",
              }
            : undefined
        }
        isShort
        map={selectedMap}
        near={{
          coKey: getCoById(openingCo ?? null)?.key ?? null,
          factionCode: hostFactionCode,
          isAwaited: isSignedIn && openingCo === undefined,
        }}
        title="New match"
      />
      <Page>
        <div className={css(styles.grid)}>
          <section aria-label="Map" className={css(styles.maps)}>
            {filterBar}
            {catalogError}
            {emptyBoard ?? (
              <div className={css(styles.mapScroll)}>
                <MapCardGrid>
                  {catalogQuery.isPending
                    ? Array.from({ length: MAP_BOARD_LOADING_PLATES }, (_, index) => (
                        <MapLoadingPlate key={index} />
                      ))
                    : catalogMaps.map((map) => (
                        <MapSelectPlate
                          isSelected={selectedMap?.mapId === map.mapId}
                          key={map.mapId}
                          map={map}
                          onSelect={chooseMap}
                        />
                      ))}
                </MapCardGrid>
                {moreMaps ? <div className={css(styles.more)}>{moreMaps}</div> : null}
              </div>
            )}
          </section>

          <div className={css(styles.side)}>
            <Sheet
              aria-label="Rules"
              army={hostFactionCode}
              css={css.raw(styles.rules, armyGround)}
            >
              <SheetBody css={css.raw(styles.form, styles.rulesBody)}>
                <div className={css({ display: "flex", flexDirection: "column" }, styles.field)}>
                  <FieldName control={nameRef}>Name</FieldName>
                  <TextInput
                    isLabelHidden
                    label="Name"
                    onChange={setOwnName}
                    placeholder="Riverside Duel"
                    ref={nameRef}
                    error={nameProblem ?? undefined}
                    value={matchName}
                  />
                </div>
                <ClockSettings clock={clock} onChange={setClock} />
                <div
                  className={css(
                    { display: "flex", flexDirection: "column" },
                    styles.field,
                    styles.funds,
                  )}
                >
                  <FieldName control={fundsRef}>Funds</FieldName>
                  <NumberInput
                    formatValue={(value) => value.toLocaleString("en-US")}
                    icon={<UiSprite name="Coin.png" />}
                    isLabelHidden
                    label="Funds"
                    max={MAX_STARTING_FUNDS}
                    min={0}
                    onChange={setStartingFunds}
                    ref={fundsRef}
                    step={1000}
                    value={startingFunds}
                  />
                </div>
                {selectedMap ? (
                  <div className={css(styles.seats)}>
                    {seatCount > 2 ? (
                      <div className={css(styles.mode)}>
                        <div
                          aria-label="Sides"
                          onKeyDown={onRadioGroupKeyDown}
                          role="radiogroup"
                          className={css(styles.segments)}
                        >
                          {[false, true].map((isTeams) => (
                            <button
                              aria-checked={(teams !== null) === isTeams}
                              key={String(isTeams)}
                              onClick={() => {
                                if ((teams !== null) !== isTeams) {
                                  setTeams(isTeams ? splitTeams(seatCount) : null);
                                }
                              }}
                              role="radio"
                              tabIndex={(teams !== null) === isTeams ? 0 : -1}
                              type="button"
                              className={css(
                                styles.segment,
                                (teams !== null) === isTeams && styles.segmentOn,
                              )}
                            >
                              {isTeams ? "Teams" : "Free-for-all"}
                            </button>
                          ))}
                        </div>
                        {teams ? <TeamShape teams={teams} /> : null}
                      </div>
                    ) : null}
                    <SeatRoster
                      aiSeats={aiSeats}
                      factionIds={shownArmies}
                      hostSlot={hostSlot}
                      onChange={(seats) => {
                        setCreateError(null);
                        // Every seat keeps the army it shows now: a seat that
                        // takes a CPU, or the host, takes that army with it.
                        setPickedArmies(shownArmies);
                        setAiSeats(seats.aiSeats);
                        setHostSlot(seats.hostSlot);
                      }}
                      onHostArmyChange={pickArmy}
                      onTeamChange={(teams) => setTeams(teams)}
                      teams={teams}
                      viewerName={session?.user.name ?? null}
                    />
                  </div>
                ) : null}
                <Restrictions
                  commanderKey={
                    <Button
                      aria-label="Edit commanders"
                      label="Edit"
                      onClick={() => setRestricting("commanders")}
                      size="sm"
                    />
                  }
                  factionCodes={shownFactionCodes}
                  lists={lists}
                  teams={teams ?? []}
                  tierList={tierList}
                  unitFactionCode={hostFactionCode}
                  unitKey={
                    <Button
                      aria-label="Edit units"
                      label="Edit"
                      onClick={() => setRestricting("units")}
                      size="sm"
                    />
                  }
                  hasLab={hasLab === true}
                  labKey={
                    <Button
                      aria-label="Edit Lab only units"
                      label="Edit"
                      onClick={() => setRestricting("labs")}
                      size="sm"
                    />
                  }
                  units={shownUnits}
                  viewerSlots={[hostSlot]}
                  viewerTeam={teams?.[hostSlot] ?? null}
                />
                <div className={css(styles.switches)}>
                  <SwitchRow
                    icon={IconFog}
                    label="Fog"
                    name="Fog of war"
                    onChange={setFogEnabled}
                    value={fogEnabled}
                  />
                  <SwitchRow
                    icon={IconLock}
                    label="Private"
                    name="Private: only players holding the link can join"
                    onChange={setIsPrivate}
                    value={isPrivate}
                  />
                  <SwitchRow
                    icon={IconOpenSeat}
                    label="Hotseat"
                    name="Hotseat: one signed-in player may claim more than one army"
                    onChange={setHotseatEnabled}
                    value={hotseatEnabled}
                  />
                </div>
                {createError ? (
                  <Stack aria-live="assertive">
                    <Banner title={createError} />
                  </Stack>
                ) : null}
              </SheetBody>
              <div
                className={css(
                  { display: "flex", flexDirection: "column" },
                  setupStyles.phoneHidden,
                  styles.rulesFoot,
                )}
              >
                <SheetFoot>
                  <Stack as="span" />
                  {createKey(false)}
                </SheetFoot>
              </div>
            </Sheet>
          </div>
        </div>

        {/* The dock stays while no map is on the form, so Create lobby never
          leaves the phone. */}
        <TaskDock
          keys={
            selectedMap === null && catalogQuery.isError ? (
              <>
                <Button
                  clickAction={async () => {
                    await catalogQuery.refetch();
                  }}
                  label="Retry"
                  size="lg"
                  css={setupStyles.dockKey}
                />
                {createKey(true)}
              </>
            ) : (
              createKey(true)
            )
          }
          label="Create"
          line={
            selectedMap ? null : (
              <>
                <span aria-hidden="true" className={css(styles.dockWell)} />
                <span className={css(styles.dockText)}>
                  <b className={css(styles.dockName)}>
                    {catalogQuery.isError ? "Maps could not be read" : "Choose a map"}
                  </b>
                </span>
              </>
            )
          }
        />

        <ModalSheet
          isOpen={isPickerOpen}
          onOpenChange={(isOpen) => {
            if (!isOpen) closePicker();
          }}
          title="Map"
          width={560}
        >
          {isPickerOpen ? (
            <>
              <div className={css({ display: "flex", flexDirection: "column" }, styles.pickerBody)}>
                {filterBar}
                {catalogError}
              </div>
              {emptyBoard ? (
                <div
                  className={css({ display: "flex", flexDirection: "column" }, styles.pickerBody)}
                >
                  {emptyBoard}
                </div>
              ) : (
                <ul className={css(styles.pickerRows)}>
                  {catalogMaps.map((map) => (
                    <li key={map.mapId}>
                      <MapRowKey
                        isChosen={selectedMap?.mapId === map.mapId}
                        map={map}
                        onChoose={() => {
                          chooseMap(map);
                          closePicker();
                        }}
                      />
                    </li>
                  ))}
                </ul>
              )}
              {moreMaps ? (
                <div
                  className={css({ display: "flex", flexDirection: "column" }, styles.pickerBody)}
                >
                  {moreMaps}
                </div>
              ) : null}
            </>
          ) : null}
        </ModalSheet>

        <ModalSheet
          isOpen={restricting === "commanders"}
          onOpenChange={(isOpen) => setRestricting(isOpen ? "commanders" : null)}
          title="Commanders"
          width={1080}
        >
          {restricting === "commanders" ? (
            <BanEditor
              draft={draft}
              factionCodes={shownFactionCodes}
              names={seatNames}
              onChange={(next) => {
                setCreateError(null);
                setBans(next);
              }}
              teams={teams ?? []}
              tierList={tierList}
            />
          ) : null}
        </ModalSheet>

        <ModalSheet
          isOpen={restricting === "units"}
          onOpenChange={(isOpen) => setRestricting(isOpen ? "units" : null)}
          title="Units"
          width={760}
        >
          {restricting === "units" ? (
            <UnitBanEditor
              factionCode={hostFactionCode}
              factionCodes={shownFactionCodes}
              names={seatNames}
              onChange={changeUnits}
              rules={shownUnits}
              teams={teams ?? []}
            />
          ) : null}
        </ModalSheet>

        <ModalSheet
          isOpen={restricting === "labs"}
          onOpenChange={(isOpen) => setRestricting(isOpen ? "labs" : null)}
          title="Lab only"
          width={760}
        >
          {restricting === "labs" ? (
            <LabUnitEditor
              factionCode={hostFactionCode}
              onChange={changeUnits}
              rules={shownUnits}
            />
          ) : null}
        </ModalSheet>
      </Page>
    </Stack>
  );
}

function MapRowKey({
  isChosen,
  map,
  onChoose,
}: {
  isChosen: boolean;
  map: MapCatalogEntry;
  onChoose: () => void;
}) {
  return (
    <button
      aria-pressed={isChosen}
      onClick={onChoose}
      type="button"
      className={css(styles.mapRow, isChosen && styles.mapRowChosen)}
    >
      <MapKeyBody map={map} />
      {isChosen ? (
        <span aria-hidden="true" className={css(styles.picked)}>
          <IconCheck size={16} />
        </span>
      ) : null}
    </button>
  );
}

function MapKeyBody({ map }: { map: MapCatalogEntry }) {
  return (
    <>
      <MatchThumb map={map} size={64} />
      <span className={css(styles.mapKeyText)}>
        <b className={css(styles.mapKeyName)}>{map.name}</b>
        <span className={css(styles.mapKeyFacts)}>{mapFacts(map)}</span>
      </span>
      {map.rank ? <MapRankMedal rank={map.rank} size="sm" /> : null}
    </>
  );
}

/**
 * A field's name in the form's label style, drawn here because the input's
 * own label is lighter. The input's hidden label stays its
 * accessible name, so this one is hidden from assistive tech.
 */
function FieldName({
  children,
  control,
}: {
  children: string;
  control: RefObject<HTMLInputElement | null>;
}) {
  return (
    <label
      aria-hidden="true"
      onClick={() => control.current?.focus()}
      className={css(styles.fieldLabel)}
    >
      {children}
    </label>
  );
}

function SwitchRow({
  icon: Icon,
  label,
  name,
  onChange,
  value,
}: {
  icon: typeof IconFog;
  label: string;
  /** What assistive tech hears, when the word alone is too short. */
  name: string;
  onChange: (value: boolean) => void;
  value: boolean;
}) {
  return (
    <div className={css(styles.switchRow)}>
      <span aria-hidden="true" className={css(styles.switchLabel)}>
        <Icon className={css(styles.switchIcon)} size={16} />
        {label}
      </span>
      <Switch isLabelHidden label={name} onChange={onChange} value={value} />
    </div>
  );
}

/** A map enters the catalog by its AWBW id, so the import is here. */
function EmptyBoard({
  filterCount,
  isNarrowed,
  isSignedIn,
  onClearFilters,
  onImported,
}: {
  filterCount: number;
  isNarrowed: boolean;
  isSignedIn: boolean;
  onClearFilters: () => void;
  onImported: (map: MapCatalogEntry) => void | Promise<void>;
}) {
  return (
    <div className={css(styles.emptyBoard)}>
      <EmptySheet
        action={
          filterCount > 0 ? (
            <Button label="Clear filters" onClick={onClearFilters} size="sm" />
          ) : undefined
        }
        title={
          !isNarrowed
            ? "No maps yet"
            : filterCount > 0
              ? "No map fits those filters"
              : "No map by that name"
        }
      />
      <AwbwImport isSignedIn={isSignedIn} onImported={onImported} />
    </div>
  );
}

function AwbwImport({
  isSignedIn,
  onImported,
}: {
  isSignedIn: boolean;
  onImported: (map: MapCatalogEntry) => void | Promise<void>;
}) {
  const [sourceMapId, setSourceMapId] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const announce = useAnnounce("assertive");
  const mutation = useMutation({
    mutationFn: importAwbwMapFn,
    onSuccess: async (map) => {
      setError(null);
      await onImported(map);
    },
  });

  function fail(message: string): void {
    setError(message);
    announce(message);
  }

  async function run(): Promise<void> {
    if (sourceMapId === null || sourceMapId <= 0) {
      fail("Enter the map's AWBW id");
      return;
    }
    setError(null);
    try {
      await mutation.mutateAsync({ data: { sourceMapId } });
    } catch (importError) {
      fail(importFailureMessage(importError));
    }
  }

  return (
    <div className={css(styles.import)}>
      <NumberInput
        description={isSignedIn ? undefined : "Sign in to import a map"}
        disabled={!isSignedIn}
        label="AWBW map ID"
        min={1}
        onChange={setSourceMapId}
        placeholder="162795"
        error={error ?? undefined}
        value={sourceMapId}
      />
      <Button
        clickAction={run}
        isDisabled={!isSignedIn}
        isLoading={mutation.isPending}
        label="Import"
      />
    </div>
  );
}

const styles = {
  grid: css.raw({
    flexDirection: "column",
    display: "grid",
    gridTemplateColumns: { base: "minmax(0, 1fr) 420px", _belowRail: "minmax(0, 1fr)" },
    alignItems: "start",
    gap: { base: "6", _phone: "4" },
  }),
  maps: css.raw({ display: { base: "grid", _phone: "none" }, gap: "4", minInlineSize: "0" }),
  // The catalog scrolls beside the rules, which stay.
  mapScroll: css.raw({
    display: "flex",
    flexDirection: "column",
    gap: "0",
    maxBlockSize: { _desktop: "calc(100dvh - {sizes.topBar} - 2 * 32px - 60px)" },
    // The ring of a tile chosen or in focus stands outside it.
    padding: "[5px]",
    margin: "[-5px]",
    overflowY: { _desktop: "auto" },
    scrollbarWidth: "thin",
  }),
  stageMap: css.raw({
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    gap: "3",
  }),
  stageMapName: css.raw({
    minBlockSize: "44px",
    minInlineSize: "0",
    padding: "0",
    borderStyle: "none",
    backgroundColor: "transparent",
    color: "inherit",
    overflow: "hidden",
    fontSize: "18",
    fontStretch: "105%",
    fontWeight: "900",
    textOverflow: "ellipsis",
    whiteSpace: "nowrap",
    cursor: "pointer",
    outlineColor: "currentColor",
  }),
  more: css.raw({ display: "flex", justifyContent: "center", paddingBlockStart: "4" }),
  // Beside a long catalog the choice so far and Create lobby stay in reach:
  // the rules hold a gutter under the top bar while the maps scroll past.
  side: css.raw({
    flexDirection: "column",
    display: "grid",
    gap: "4",
    minInlineSize: "0",
    position: { _desktop: "sticky" },
    insetBlockStart: { _desktop: "calc({sizes.topBar} + 32px)" },
  }),
  // A window shorter than the rules scrolls the form inside the sheet, and
  // Create lobby stays at its foot.
  rules: css.raw({
    display: { _desktop: "flex" },
    flexDirection: "column",
    maxBlockSize: { _desktop: "calc(100dvh - {sizes.topBar} - 2 * 32px)" },
  }),
  rulesBody: css.raw({ minBlockSize: "0", overflowY: { _desktop: "auto" } }),
  rulesFoot: css.raw({ flexShrink: "0" }),
  form: css.raw({ display: "grid", gap: "6", paddingBlockStart: "5" }),
  funds: css.raw({ maxInlineSize: { base: "220px", _phone: "none" } }),
  field: css.raw({ display: "grid", gap: "1.5" }),
  fieldLabel: css.raw({ fontSize: "14", fontWeight: "650" }),
  switches: css.raw({ display: "grid" }),
  switchRow: css.raw({
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    gap: "4",
    minBlockSize: "44px",
    paddingBlock: "1.5",
  }),
  switchLabel: css.raw({
    display: "inline-flex",
    alignItems: "center",
    gap: "2",
    fontWeight: "700",
  }),
  switchIcon: css.raw({ color: "text.secondary" }),
  mapKeyText: css.raw({
    flexDirection: "column",
    display: "grid",
    gap: "1",
    flexGrow: "1",
    minInlineSize: "0",
  }),
  mapKeyName: css.raw({
    overflow: "hidden",
    fontSize: "16",
    fontWeight: "700",
    textOverflow: "ellipsis",
    whiteSpace: "nowrap",
  }),
  mapKeyFacts: css.raw({
    textStyle: "figure",
    color: "text.secondary",
    display: "block",
    fontSize: "11.5",
    fontWeight: "500",
    lineHeight: "1.35",
    letterSpacing: "0.02em",
    whiteSpace: "normal",
    overflowWrap: "anywhere",
  }),
  pickerBody: css.raw({ display: "grid", gap: "3", padding: "4" }),
  pickerRows: css.raw({ margin: "0", padding: "0", listStyle: "none" }),
  mapRow: css.raw({
    display: "flex",
    alignItems: "center",
    gap: "3",
    inlineSize: "100%",
    minBlockSize: "80px",
    paddingBlock: "2",
    paddingInline: "4",
    borderStyle: "none",
    borderBlockStartColor: "rule",
    borderBlockStartStyle: "solid",
    borderBlockStartWidth: "1px",
    backgroundColor: { base: "transparent", _hover: "paper", _active: "paper" },
    color: "text",
    font: "inherit",
    textAlign: "start",
    cursor: "pointer",
  }),
  mapRowChosen: css.raw({
    backgroundColor: { base: "paper.well", _hover: "paper.well", _active: "paper.well" },
  }),
  picked: css.raw({
    flexDirection: "column",
    display: "grid",
    placeItems: "center",
    flexShrink: "0",
    inlineSize: "28px",
    blockSize: "28px",
    borderRadius: "50%",
    backgroundColor: "mark",
    color: "mark.on",
  }),
  seats: css.raw({ display: "grid", gap: "3" }),
  mode: css.raw({ display: "flex", alignItems: "center", gap: "4" }),
  segments: css.raw({ display: "flex", padding: "[3px]", backgroundColor: "paper.well" }),
  segment: css.raw({
    minBlockSize: { base: "34px", _phone: "44px" },
    paddingInline: "3.5",
    borderStyle: "none",
    backgroundColor: "transparent",
    color: "text.secondary",
    font: "inherit",
    fontSize: "14",
    fontWeight: "650",
    cursor: "pointer",
  }),
  segmentOn: css.raw({ backgroundColor: "mark", color: "mark.on" }),
  dockText: css.raw({ display: "grid", gap: "[3px]", minInlineSize: "0" }),
  dockName: css.raw({
    overflow: "hidden",
    fontSize: "15.5",
    fontWeight: "700",
    textOverflow: "ellipsis",
    whiteSpace: "nowrap",
  }),
  dockWell: css.raw({
    display: "flex",
    flexDirection: "column",
    flexShrink: "0",
    inlineSize: "48px",
    blockSize: "48px",
    backgroundColor: "paper.well",
  }),
  emptyBoard: css.raw({ display: "grid", gap: "4" }),
  import: css.raw({ display: "flex", alignItems: "flex-end", flexWrap: "wrap", gap: "2" }),
};
