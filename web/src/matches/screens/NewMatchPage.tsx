import { useAnnounce } from "@astryxdesign/core/hooks";
import { Icon } from "@astryxdesign/core/Icon";
import { NumberInput } from "@astryxdesign/core/NumberInput";
import { HStack, VStack } from "@astryxdesign/core/Stack";
import { Switch } from "@astryxdesign/core/Switch";
import { Text } from "@astryxdesign/core/Text";
import { TextInput } from "@astryxdesign/core/TextInput";
import { colorVars } from "@astryxdesign/core/theme/tokens.stylex";
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import * as stylex from "@stylexjs/stylex";
import { useEffect, useId, useMemo, useRef, useState, type RefObject } from "react";
import { useAppSession } from "#/auth/useAppSession.ts";
import { useSignInSearch } from "#/auth/useSignInSearch.ts";
import { coRoster, getCoById } from "#/co_roster.ts";
import { coTierListFor } from "#/co_tiers.ts";
import { CoFace } from "#/components/CoFace.tsx";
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
import { banDraft, seatBans, seatListsFor, seatsAlike, type BanDraft } from "#/matches/co_bans.ts";
import { ClockSettings, validateClock } from "#/matches/components/ClockSettings.tsx";
import { BanEditor, BanLines } from "#/matches/components/SeatBans.tsx";
import {
  RuleTabs,
  CoRow,
  RuleWell,
  UnitEditor,
  UnitRow,
  ruleTabId,
} from "#/matches/components/UnitRules.tsx";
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
import { labTiles, NO_UNIT_RULES, unitRulesForMap, type UnitRules } from "#/matches/unit_rules.ts";
import { FrontLine } from "#/play/FrontLine.tsx";
import { MatchThumb } from "#/play/MatchThumb.tsx";
import { Facts } from "#/play/Facts.tsx";
import { setupStyles } from "#/play/setup.tsx";
import { TaskDock } from "#/play/TaskDock.tsx";
import { awbrnVars } from "#/themes/awbrnTokens.stylex.ts";
import { armyGround } from "#/ui/armyGround.ts";
import { Button } from "#/ui/Button.tsx";
import { quietKey } from "#/ui/quietKey.ts";
import { useOpeningCo } from "#/play/opening_co.ts";
import { RouterButton } from "#/ui/astryx-links.tsx";
import { EmptySheet, ProblemBanner } from "#/ui/EmptySheet.tsx";
import { IconBack, IconCheck, IconFog, IconLock, IconNext, IconOpenSeat } from "#/ui/icons.tsx";
import { ModalSheet } from "#/ui/ModalSheet.tsx";
import { Page } from "#/ui/Page.tsx";
import { pageLayout } from "#/ui/pageLayout.stylex.ts";
import { onRadioGroupKeyDown } from "#/ui/radioGroup.ts";
import { Sheet, SheetBody, SheetFoot } from "#/ui/Sheet.tsx";

/** How long the board waits after a keystroke before it searches. */
const SEARCH_DEBOUNCE_MS = 250;

/** A board nothing has been asked of yet. Held still so state stays stable. */
const NO_MAP_FILTERS: Required<MapCatalogFilter> = { playerCounts: [], ranks: [], tags: [] };

/** A match that takes no CO away. */
const NO_BANS: BanDraft = { all: [], seats: [] };

/** How many banned faces the Banned well shows before it counts the rest. */
const BANNED_FACES_SHOWN = 8;

export function NewMatchPage({ chosenMapId }: { chosenMapId?: string }) {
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
  const [isBansOpen, setIsBansOpen] = useState(false);
  // Which tab the Restrictions dialog shows, and the Units tab's brush on opening.
  const [rulesTab, setRulesTab] = useState<"cos" | "units">("cos");
  const rulesPanelId = useId();
  const [unitBrush, setUnitBrush] = useState<"banned" | "lab">("banned");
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
  const [aiSeats, setAiSeats] = useState<ReadonlyMap<number, AiProfileId>>(NO_AI_SEATS);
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
    if (!session) {
      setCreateError("Sign in to create a match.");
      return;
    }
    if (!selectedMap) {
      setCreateError("Choose a map first.");
      return;
    }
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
    if (bans.all.length >= coRoster.length) {
      setCreateError("Leave at least one CO for the players to choose.");
      return;
    }
    if (aiSeats.size >= selectedMap.playerCount) {
      setCreateError("Leave a seat open for yourself.");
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
      const unitRules = unitRulesForMap(units, labTiles(chosenRevision.terrain).length > 0);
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
            seatBannedCoIds: seatListsFor(bans.seats, selectedMap.playerCount),
            teams: teams ? [...teams] : undefined,
            unitBans: [...unitRules.unitBans],
            labUnits: [...unitRules.labUnits],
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
  const lists = { bannedCoIds: draft.all, seatBannedCoIds: draft.seats };
  const shownFactionCodes = shownArmies.map((factionId) => getFactionById(factionId)?.code ?? "os");
  const tierList = coTierListFor({ fogEnabled, playerCount: selectedMap?.playerCount ?? 2 });
  const hostFactionCode = shownFactionCodes[hostSlot] ?? "os";
  function openBans(tab: "cos" | "units", brush: "banned" | "lab" = "banned"): void {
    setRulesTab(tab);
    setUnitBrush(brush);
    setIsBansOpen(true);
  }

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
    <ProblemBanner
      action={<Button label="Retry" onClick={() => void catalogQuery.refetch()} size="sm" />}
      title="The map catalog could not be read"
    />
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
  const openingCo = useOpeningCo(
    useMemo(() => new Set(bans.all), [bans.all]),
    "",
    { isEnabled: isSignedIn },
  );

  const createKey = (isDock: boolean) =>
    isSignedIn ? (
      <Button
        clickAction={handleCreateLobby}
        isDisabled={createMatchMutation.isPending || selectedMap === null}
        isLoading={createMatchMutation.isPending}
        label="Create lobby"
        size="lg"
        variant="primary"
        xstyle={isDock ? setupStyles.dockKey : undefined}
      />
    ) : (
      <RouterButton
        label="Sign in"
        search={signInSearch}
        size="lg"
        to="/auth"
        variant="primary"
        xstyle={isDock ? setupStyles.dockKey : undefined}
      />
    );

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
    <VStack gap={0}>
      <FrontLine
        call={
          <HStack align="center" xstyle={styles.stageMap}>
            <Button
              icon={<Icon icon={IconBack} />}
              isDisabled={catalogMaps.length < 2}
              isIconOnly
              label="Previous map"
              onClick={() => turnMap(-1)}
              xstyle={quietKey.outline}
            />
            <button
              aria-haspopup="dialog"
              aria-label={selectedMap ? `Map: ${selectedMap.name}. Change map` : "Choose a map"}
              onClick={() => setIsPickerOpen(true)}
              type="button"
              {...stylex.props(styles.stageMapName)}
            >
              {selectedMap?.name ?? "Choose a map"}
            </button>
            <Button
              icon={<Icon icon={IconNext} />}
              isDisabled={catalogMaps.length < 2}
              isIconOnly
              label="Next map"
              onClick={() => turnMap(1)}
              xstyle={quietKey.outline}
            />
          </HStack>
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
        <VStack xstyle={styles.grid}>
          <section aria-label="Map" {...stylex.props(styles.maps)}>
            {filterBar}
            {catalogError}
            {emptyBoard ?? (
              <VStack gap={0} xstyle={styles.mapScroll}>
                <MapCardGrid>
                  {catalogQuery.isPending
                    ? Array.from({ length: MAP_BOARD_LOADING_PLATES }, (_, index) => (
                        <MapLoadingPlate index={index} key={index} />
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
                {moreMaps ? <HStack xstyle={styles.more}>{moreMaps}</HStack> : null}
              </VStack>
            )}
          </section>

          <VStack xstyle={styles.side}>
            <Sheet aria-label="Rules" xstyle={[styles.rules, armyGround.ground(hostFactionCode)]}>
              <SheetBody xstyle={[styles.form, styles.rulesBody]}>
                <VStack xstyle={styles.field}>
                  <FieldName control={nameRef}>Name</FieldName>
                  <TextInput
                    isLabelHidden
                    label="Name"
                    onChange={setOwnName}
                    placeholder="Riverside Duel"
                    ref={nameRef}
                    status={nameProblem ? { type: "error", message: nameProblem } : undefined}
                    value={matchName}
                  />
                </VStack>
                <ClockSettings clock={clock} onChange={setClock} />
                <VStack xstyle={[styles.field, styles.funds]}>
                  <FieldName control={fundsRef}>Funds</FieldName>
                  <NumberInput
                    formatValue={(value) => value.toLocaleString("en-US")}
                    isIntegerOnly
                    isLabelHidden
                    label="Funds"
                    max={MAX_STARTING_FUNDS}
                    min={0}
                    onChange={setStartingFunds}
                    ref={fundsRef}
                    startIcon={CoinIcon}
                    step={1000}
                    value={startingFunds}
                  />
                </VStack>
                {selectedMap ? (
                  <VStack xstyle={styles.seats}>
                    {seatCount > 2 ? (
                      <HStack xstyle={styles.mode}>
                        <HStack
                          aria-label="Sides"
                          onKeyDown={onRadioGroupKeyDown}
                          role="radiogroup"
                          xstyle={styles.segments}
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
                              {...stylex.props(
                                styles.segment,
                                (teams !== null) === isTeams && styles.segmentOn,
                              )}
                            >
                              {isTeams ? "Teams" : "Free-for-all"}
                            </button>
                          ))}
                        </HStack>
                        {teams ? <TeamShape teams={teams} /> : null}
                      </HStack>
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
                  </VStack>
                ) : null}
                {!seatsAlike(lists, seatCount) ? (
                  <VStack aria-label="Banned" role="group" xstyle={styles.field}>
                    <HStack xstyle={styles.bannedHead}>
                      <Text color="inherit" type="inherit" xstyle={styles.fieldLabel}>
                        Banned
                      </Text>
                      <Button label="Edit" onClick={() => openBans("cos")} size="sm" />
                    </HStack>
                    <BanLines
                      factionCodes={shownFactionCodes}
                      lists={lists}
                      teams={teams ?? []}
                      tierList={tierList}
                      viewerSlots={[hostSlot]}
                      viewerTeam={teams?.[hostSlot] ?? null}
                    />
                    {units.unitBans.length > 0 ? (
                      <RuleWell>
                        <UnitRow
                          factionCode={hostFactionCode}
                          kinds={units.unitBans}
                          label="Units"
                        />
                      </RuleWell>
                    ) : null}
                  </VStack>
                ) : units.unitBans.length > 0 ? (
                  <RuleWell label="Banned">
                    <CoRow
                      coIds={[...seatBans(lists, 0)]}
                      edit={<Button label="Edit" onClick={() => openBans("cos")} size="sm" />}
                    />
                    <UnitRow factionCode={hostFactionCode} kinds={units.unitBans} label="Units" />
                  </RuleWell>
                ) : (
                  <BannedWell bannedCoIds={seatBans(lists, 0)} onEdit={() => openBans("cos")} />
                )}
                {units.labUnits.length > 0 ? (
                  <RuleWell label="Lab units">
                    <UnitRow
                      edit={
                        <Button label="Edit" onClick={() => openBans("units", "lab")} size="sm" />
                      }
                      factionCode={hostFactionCode}
                      isLab
                      kinds={units.labUnits}
                    />
                  </RuleWell>
                ) : null}
                <VStack xstyle={styles.switches}>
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
                </VStack>
                {createError ? (
                  <VStack aria-live="assertive">
                    <ProblemBanner title={createError} />
                  </VStack>
                ) : null}
              </SheetBody>
              <VStack xstyle={[setupStyles.phoneHidden, styles.rulesFoot]}>
                <SheetFoot>
                  <VStack as="span" />
                  {createKey(false)}
                </SheetFoot>
              </VStack>
            </Sheet>
          </VStack>
        </VStack>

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
                  xstyle={setupStyles.dockKey}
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
                <VStack as="span" aria-hidden="true" xstyle={styles.dockWell} />
                <VStack as="span" xstyle={styles.dockText}>
                  <b {...stylex.props(styles.dockName)}>
                    {catalogQuery.isError ? "Maps could not be read" : "Choose a map"}
                  </b>
                </VStack>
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
              <VStack xstyle={styles.pickerBody}>
                {filterBar}
                {catalogError}
              </VStack>
              {emptyBoard ? (
                <VStack xstyle={styles.pickerBody}>{emptyBoard}</VStack>
              ) : (
                <ul {...stylex.props(styles.pickerRows)}>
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
              {moreMaps ? <VStack xstyle={styles.pickerBody}>{moreMaps}</VStack> : null}
            </>
          ) : null}
        </ModalSheet>

        <ModalSheet
          head={<RuleTabs onChange={setRulesTab} panelId={rulesPanelId} tab={rulesTab} />}
          isOpen={isBansOpen}
          onOpenChange={setIsBansOpen}
          title="Restrictions"
          width={760}
        >
          <VStack
            aria-labelledby={ruleTabId(rulesPanelId, rulesTab)}
            gap={0}
            id={rulesPanelId}
            role="tabpanel"
          >
            {isBansOpen && rulesTab === "units" ? (
              <UnitEditor
                factionCode={hostFactionCode}
                hasLab={hasLab === true}
                initialBrush={unitBrush}
                onChange={(next) => {
                  setCreateError(null);
                  setUnits(next);
                }}
                rules={units}
              />
            ) : isBansOpen ? (
              <BanEditor
                draft={draft}
                factionCodes={shownFactionCodes}
                names={shownFactionCodes.map((_, slotIndex) => {
                  if (slotIndex === hostSlot) return session?.user.name ?? "You";
                  const profileId = aiSeats.get(slotIndex);
                  return profileId ? aiSeatName(profileId) : null;
                })}
                onChange={(next) => {
                  setCreateError(null);
                  setBans(next);
                }}
                teams={teams ?? []}
                tierList={tierList}
              />
            ) : null}
          </VStack>
        </ModalSheet>
      </Page>
    </VStack>
  );
}

function CoinIcon() {
  return <UiSprite name="Coin.png" />;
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
      {...stylex.props(styles.mapRow, isChosen && styles.mapRowChosen)}
    >
      <MapKeyBody map={map} />
      {isChosen ? (
        <VStack as="span" aria-hidden="true" xstyle={styles.picked}>
          <Icon icon={IconCheck} size="sm" />
        </VStack>
      ) : null}
    </button>
  );
}

function MapKeyBody({ map }: { map: MapCatalogEntry }) {
  return (
    <>
      <MatchThumb map={map} size={64} />
      <VStack as="span" xstyle={styles.mapKeyText}>
        <b {...stylex.props(styles.mapKeyName)}>{map.name}</b>
        <Facts>{mapFacts(map)}</Facts>
      </VStack>
      {map.rank ? <MapRankMedal rank={map.rank} size="sm" /> : null}
    </>
  );
}

function BannedWell({
  bannedCoIds,
  onEdit,
}: {
  bannedCoIds: ReadonlySet<number>;
  onEdit: () => void;
}) {
  const banned = [...bannedCoIds].map((coId) => getCoById(coId)).filter((co) => co !== null);
  const shown = banned.slice(0, BANNED_FACES_SHOWN);
  if (banned.length === 0) return <Button label="Ban commanders" onClick={onEdit} />;
  return (
    <VStack aria-label="Banned" role="group" xstyle={styles.field}>
      <Text color="inherit" type="inherit" xstyle={styles.fieldLabel}>
        Banned
      </Text>
      <HStack xstyle={styles.banned}>
        <HStack as="span" xstyle={styles.bannedFaces}>
          {shown.map((co) => (
            <CoFace coKey={co.key} key={co.key} xstyle={styles.bannedFace} />
          ))}
          {banned.length > shown.length ? (
            <Text color="secondary">+{banned.length - shown.length}</Text>
          ) : null}
        </HStack>
        <Button label="Edit" onClick={onEdit} size="sm" />
      </HStack>
    </VStack>
  );
}

/**
 * A field's name in the form's label style, drawn here because the input's
 * own label is the lighter Astryx default. The input's hidden label stays its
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
      {...stylex.props(styles.fieldLabel)}
    >
      {children}
    </label>
  );
}

function SwitchRow({
  icon,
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
    <HStack xstyle={styles.switchRow}>
      <HStack as="span" aria-hidden="true" xstyle={styles.switchLabel}>
        <Icon icon={icon} size="sm" xstyle={styles.switchIcon} />
        {label}
      </HStack>
      <Switch isLabelHidden label={name} onChange={onChange} value={value} />
    </HStack>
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
    <VStack xstyle={styles.emptyBoard}>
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
    </VStack>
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
  const announce = useAnnounce();
  const mutation = useMutation({
    mutationFn: importAwbwMapFn,
    onSuccess: async (map) => {
      setError(null);
      await onImported(map);
    },
  });

  function fail(message: string): void {
    setError(message);
    announce(message, "assertive");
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
    <HStack xstyle={styles.import}>
      <NumberInput
        disabledMessage="Sign in to import a map"
        isDisabled={!isSignedIn}
        isIntegerOnly
        label="AWBW map ID"
        min={1}
        onChange={setSourceMapId}
        placeholder="162795"
        status={error ? { type: "error", message: error } : undefined}
        value={sourceMapId}
      />
      <Button
        clickAction={run}
        isDisabled={!isSignedIn}
        isLoading={mutation.isPending}
        label="Import"
      />
    </HStack>
  );
}

const styles = stylex.create({
  grid: {
    display: "grid",
    gridTemplateColumns: {
      default: "minmax(0, 1fr) 420px",
      [pageLayout.belowRailMedia]: "minmax(0, 1fr)",
    },
    alignItems: "start",
    gap: {
      default: "24px",
      [pageLayout.phoneMedia]: "16px",
    },
  },
  maps: {
    display: {
      default: "grid",
      [pageLayout.phoneMedia]: "none",
    },
    gap: "16px",
    minInlineSize: 0,
  },
  // The catalog scrolls beside the rules, which stay.
  mapScroll: {
    maxBlockSize: {
      default: null,
      [pageLayout.desktopMedia]: `calc(100dvh - ${pageLayout.topBarHeight} - 2 * ${pageLayout.gutterDesktop} - 60px)`,
    },
    // The ring of a tile chosen or in focus stands outside it.
    padding: "5px",
    margin: "-5px",
    overflowY: { default: null, [pageLayout.desktopMedia]: "auto" },
    scrollbarWidth: "thin",
  },
  stageMap: {
    justifyContent: "space-between",
    gap: "12px",
  },
  stageMapName: {
    minBlockSize: "44px",
    minInlineSize: 0,
    padding: 0,
    borderStyle: "none",
    backgroundColor: "transparent",
    color: "inherit",
    overflow: "hidden",
    fontFamily: "inherit",
    fontSize: "18px",
    fontStretch: "105%",
    fontWeight: 900,
    textOverflow: "ellipsis",
    whiteSpace: "nowrap",
    cursor: "pointer",
    outlineColor: "currentColor",
  },
  more: {
    justifyContent: "center",
    paddingBlockStart: "16px",
  },
  // Beside a long catalog the choice so far and Create lobby stay in reach:
  // the rules hold a gutter under the top bar while the maps scroll past.
  side: {
    display: "grid",
    gap: "16px",
    minInlineSize: 0,
    position: {
      default: null,
      [pageLayout.desktopMedia]: "sticky",
    },
    insetBlockStart: {
      default: null,
      [pageLayout.desktopMedia]: `calc(${pageLayout.topBarHeight} + ${pageLayout.gutterDesktop})`,
    },
  },
  // A window shorter than the rules scrolls the form inside the sheet, and
  // Create lobby stays at its foot.
  rules: {
    display: {
      default: null,
      [pageLayout.desktopMedia]: "flex",
    },
    flexDirection: "column",
    maxBlockSize: {
      default: null,
      [pageLayout.desktopMedia]: `calc(100dvh - ${pageLayout.topBarHeight} - 2 * ${pageLayout.gutterDesktop})`,
    },
  },
  rulesBody: {
    minBlockSize: 0,
    overflowY: {
      default: null,
      [pageLayout.desktopMedia]: "auto",
    },
  },
  rulesFoot: {
    flexShrink: 0,
  },
  form: {
    display: "grid",
    gap: "24px",
    paddingBlockStart: "20px",
  },
  funds: {
    maxInlineSize: {
      default: "220px",
      [pageLayout.phoneMedia]: "none",
    },
  },
  field: {
    display: "grid",
    gap: "6px",
  },
  fieldLabel: {
    fontSize: awbrnVars.text14,
    fontWeight: 650,
  },
  banned: {
    alignItems: "center",
    gap: "12px",
    minBlockSize: "56px",
    paddingBlock: "8px",
    paddingInline: "10px",
    backgroundColor: awbrnVars.paper,
  },
  bannedFaces: {
    display: "inline-flex",
    flexWrap: "wrap",
    alignItems: "center",
    gap: "4px",
    flexGrow: 1,
    minInlineSize: 0,
  },
  bannedFace: {
    filter: "grayscale(1)",
    opacity: 0.8,
  },
  switches: {
    display: "grid",
  },
  switchRow: {
    alignItems: "center",
    justifyContent: "space-between",
    gap: "16px",
    minBlockSize: "44px",
    paddingBlock: "6px",
  },
  switchLabel: {
    display: "inline-flex",
    alignItems: "center",
    gap: "8px",
    fontWeight: 700,
  },
  switchIcon: {
    color: colorVars["--color-text-secondary"],
  },
  mapKeyText: {
    display: "grid",
    gap: "4px",
    flexGrow: 1,
    minInlineSize: 0,
  },
  mapKeyName: {
    overflow: "hidden",
    fontSize: awbrnVars.text16,
    fontWeight: 700,
    textOverflow: "ellipsis",
    whiteSpace: "nowrap",
  },
  pickerBody: {
    display: "grid",
    gap: "12px",
    padding: "16px",
  },
  pickerRows: {
    margin: 0,
    padding: 0,
    listStyle: "none",
  },
  mapRow: {
    display: "flex",
    alignItems: "center",
    gap: "12px",
    inlineSize: "100%",
    minBlockSize: "80px",
    paddingBlock: "8px",
    paddingInline: "16px",
    borderStyle: "none",
    borderBlockStartColor: awbrnVars.rule,
    borderBlockStartStyle: "solid",
    borderBlockStartWidth: "1px",
    backgroundColor: {
      default: "transparent",
      ":hover": { default: null, [pageLayout.hoverMedia]: awbrnVars.paper },
      ":active": awbrnVars.paper,
    },
    color: colorVars["--color-text-primary"],
    font: "inherit",
    textAlign: "start",
    cursor: "pointer",
  },
  mapRowChosen: {
    backgroundColor: awbrnVars.paperWell,
  },
  picked: {
    display: "grid",
    placeItems: "center",
    flexShrink: 0,
    inlineSize: "28px",
    blockSize: "28px",
    borderRadius: "50%",
    backgroundColor: awbrnVars.mark,
    color: awbrnVars.onMark,
  },
  seats: {
    display: "grid",
    gap: "12px",
  },
  mode: {
    alignItems: "center",
    gap: "16px",
  },
  segments: {
    padding: "3px",
    backgroundColor: awbrnVars.paperWell,
  },
  segment: {
    minBlockSize: {
      default: "34px",
      [pageLayout.phoneMedia]: "44px",
    },
    paddingInline: "14px",
    borderStyle: "none",
    backgroundColor: "transparent",
    color: colorVars["--color-text-secondary"],
    font: "inherit",
    fontSize: awbrnVars.text14,
    fontWeight: 650,
    cursor: "pointer",
  },
  segmentOn: {
    backgroundColor: awbrnVars.mark,
    color: awbrnVars.onMark,
  },
  bannedHead: {
    alignItems: "center",
    justifyContent: "space-between",
  },
  dockText: {
    display: "grid",
    gap: "3px",
    minInlineSize: 0,
  },
  dockName: {
    overflow: "hidden",
    fontSize: awbrnVars.text15_5,
    fontWeight: 700,
    textOverflow: "ellipsis",
    whiteSpace: "nowrap",
  },
  dockWell: {
    flexShrink: 0,
    inlineSize: "48px",
    blockSize: "48px",
    backgroundColor: awbrnVars.paperWell,
  },
  emptyBoard: {
    display: "grid",
    gap: "16px",
  },
  import: {
    alignItems: "flex-end",
    flexWrap: "wrap",
    gap: "8px",
  },
});
