import { Card } from "@astryxdesign/core/Card";
import { FileInput } from "@astryxdesign/core/FileInput";
import { Grid } from "@astryxdesign/core/Grid";
import { useAnnounce } from "@astryxdesign/core/hooks";
import { Selector } from "@astryxdesign/core/Selector";
import { Icon } from "@astryxdesign/core/Icon";
import { HStack, Stack, VStack } from "@astryxdesign/core/Stack";
import { Text } from "@astryxdesign/core/Text";
import { TextInput } from "@astryxdesign/core/TextInput";
import * as stylex from "@stylexjs/stylex";
import { Fragment, useCallback, useEffect, useEffectEvent, useRef, useState } from "react";
import { getAwbwGameFn } from "#/awbw/awbw.functions.ts";
import type { AwbwGameSnapshot } from "#/awbw/schemas.ts";
import { parseAwbwGameId } from "#/awbw/parsers.ts";
import { useCanvasCourierSurface } from "#/canvas_courier/index.ts";
import { EngineFailedNotice, PlannerErrorNotice } from "#/components/FailureNotices.tsx";
import { CoArt } from "#/components/CoArt.tsx";
import { FactionCrest } from "#/components/FactionCrest.tsx";
import { armyGround } from "#/ui/armyGround.ts";
import { IconCheck } from "#/ui/icons.tsx";
import { PlannerBoard } from "./PlannerBoard.tsx";
import { coRoster } from "#/co_roster.ts";
import {
  useCurrentReplayRunner,
  useEngineFailure,
  useReplayRunner,
} from "#/engine/runtime_context.tsx";
import { frontShape } from "#/play/front_shape.ts";
import { factionColorVar } from "#/ui/faction_colors.ts";
import { useGameStore } from "#/engine/store.ts";
import { teamLabel } from "#/matches/teams.ts";
import { takePlannerFile } from "#/planner/planner_handoff.ts";
import { awbrnVars } from "#/themes/awbrnTokens.stylex.ts";
import { Button } from "#/ui/Button.tsx";
import { Page, PageHeader } from "#/ui/Page.tsx";
import {
  DEFAULT_SEAT,
  NO_CO_ID,
  parseStars,
  seatSetup,
  setupFromAwbwGame,
  type SeatInput,
} from "./planner_seats.ts";
import type { GameRunner } from "#/engine/game_runner.ts";
import type { PlannerLuck } from "#/engine/worker_module.ts";
import type { MovePlannerSummary } from "#/wasm/awbrn_wasm.js";
import { pageLayout } from "#/ui/pageLayout.stylex.ts";

const NO_CO_LABEL = "No CO";
const NO_PREVIEW_LABEL = "None";
const CO_OPTIONS = [NO_CO_LABEL, ...coRoster.map((co) => co.displayName)];

interface LoadedPlanner {
  data: Uint8Array;
  summary: MovePlannerSummary;
}

export function PlannerPage() {
  const runner = useReplayRunner();
  const engineFailure = useEngineFailure(runner);
  const currentRunner = useCurrentReplayRunner();
  // Why there is no board: it would not open, or would not load. The map
  // not loading is told to the request that asked for the board.
  const [boardFailure, setBoardFailure] = useState<string | null>(null);
  const boardsAsked = useRef(0);
  const strikesError = useGameStore((state) => state.areaStrikes?.error);
  const [plannerFile, setPlannerFile] = useState<File | null>(null);
  const [planner, setPlanner] = useState<LoadedPlanner | null>(null);
  const [mapId, setMapId] = useState("");
  /** The AWBW game link, or game ID, that the setup is filled from. */
  const [gameLink, setGameLink] = useState("");
  const [isFillingFromGame, setIsFillingFromGame] = useState(false);
  const [filledFrom, setFilledFrom] = useState<string | null>(null);
  const announce = useAnnounce();
  /**
   * Count the changes to the game link and to the planner file. A read keeps
   * the counts from when it started, so that it can find out when it finishes
   * whether the inputs that it read are still there.
   */
  const gameLinkChanges = useRef(0);
  const plannerFileChanges = useRef(0);
  // Whether the page is still open, so a read it outlives starts no engine.
  const isOpen = useRef(false);
  useEffect(() => {
    isOpen.current = true;
    return () => {
      isOpen.current = false;
    };
  }, []);

  /** Show the result of a fill, and tell a screen reader, which cannot see it appear. */
  function reportFilled(message: string) {
    setFilledFrom(message);
    announce(message);
  }
  /** A game read before its planner file was chosen, to apply to the file. */
  const pendingGame = useRef<AwbwGameSnapshot | null>(null);
  const [firstPlayerId, setFirstPlayerId] = useState("");
  /** The army whose missiles the board previews, or "" for none. */
  const [previewedPlayerId, setPreviewedPlayerId] = useState("");
  const [seats, setSeats] = useState<Record<number, SeatInput>>({});
  // The reads below finish after later renders, so they read the planner and
  // the seats from here, not from the render that started them.
  const loadedPlanner = useRef<LoadedPlanner | null>(null);
  const seatsRef = useRef(seats);
  seatsRef.current = seats;
  const [error, setError] = useState<string | null>(null);
  const [isBoardRequested, setIsBoardRequested] = useState(false);
  const [isAfterStrikes, setIsAfterStrikes] = useState(false);
  const [luck, setLuck] = useState<PlannerLuck>("average");
  // Each board opens afresh, though the next may share the last one's map.
  const [boardCount, setBoardCount] = useState(0);

  const reportError = useCallback((cause: unknown, fallback: string) => {
    setError(cause instanceof Error ? cause.message : fallback);
  }, []);

  async function handlePlannerFileChange(files: File | File[] | null) {
    const file = Array.isArray(files) ? files[0] : files;
    // Only a newer file makes this read stale. A game link changed during the
    // read makes the game that was waiting stale, not the file.
    const fileChange = ++plannerFileChanges.current;
    const linkChange = gameLinkChanges.current;
    setError(null);
    loadedPlanner.current = null;
    setPlanner(null);
    setFirstPlayerId("");
    setPreviewedPlayerId("");
    setSeats({});
    setFilledFrom(null);
    if (!file) return;

    try {
      const data = new Uint8Array(await file.arrayBuffer());
      // A file handed over from the replay page is read as this page opens,
      // and the replay page's runner, which this render was given, is let go
      // of during the read. A page closed during it asks for no runner.
      if (!isOpen.current || fileChange !== plannerFileChanges.current) return;
      const summary = await currentRunner().readMovePlanner(data);
      if (fileChange !== plannerFileChanges.current) return;
      loadedPlanner.current = { data, summary };
      setPlanner(loadedPlanner.current);
      setFirstPlayerId(String(summary.players[0]?.playerId ?? ""));
      // Both branches read the game link from when the read started.
      if (linkChange !== gameLinkChanges.current) return;
      const game = pendingGame.current;
      if (game) {
        pendingGame.current = null;
        applyGame(game, summary, {});
      } else if (gameLink.trim() === "" && summary.gameId) {
        // The file names the game that it was saved from, which is most often
        // the game to fill the setup from.
        setGameLink(`https://awbw.amarriner.com/game.php?games_id=${summary.gameId}`);
      }
    } catch (cause) {
      if (fileChange !== plannerFileChanges.current) return;
      reportError(cause, "The move planner file could not be read.");
    }
  }

  // A planner file chosen on the replay page, which sent it here.
  const openHandedFile = useEffectEvent((file: File) => {
    setPlannerFile(file);
    void handlePlannerFileChange(file);
  });
  useEffect(() => {
    const file = takePlannerFile();
    if (file) openHandedFile(file);
  }, []);

  const seatFor = (playerId: number) => seats[playerId] ?? DEFAULT_SEAT;
  const updateSeat = (playerId: number, change: Partial<SeatInput>) =>
    setSeats((current) => ({
      ...current,
      [playerId]: { ...(current[playerId] ?? DEFAULT_SEAT), ...change },
    }));

  const firesStrikes = (coId: number) => planner?.summary.areaStrikeCoIds.includes(coId) ?? false;
  // The armies whose CO has missiles to preview.
  const strikeArmies =
    planner?.summary.players.filter((player) => firesStrikes(seatFor(player.playerId).coId)) ?? [];

  function changeCo(playerId: number, coId: number) {
    updateSeat(playerId, { coId });
    // The first army with missiles is the one to watch, until the player
    // picks another.
    if (firesStrikes(coId) && previewedPlayerId === "") {
      setPreviewedPlayerId(String(playerId));
    } else if (!firesStrikes(coId) && previewedPlayerId === String(playerId)) {
      setPreviewedPlayerId("");
    }
  }

  function changePreview(playerId: string) {
    setPreviewedPlayerId(playerId);
    if (!isBoardRequested) return;
    void runner
      .setPlannerPreviewedPlayer(playerId === "" ? null : Number(playerId))
      .catch((cause) => reportError(cause, "The board could not preview those missiles."));
  }

  const previewSelector =
    strikeArmies.length > 0 ? (
      <Selector
        label="Preview missiles of"
        labelTooltip="The board shows where this army's missiles would land if its super power started now, on every army's turn."
        onChange={(value) =>
          changePreview(
            String(strikeArmies.find((player) => player.factionName === value)?.playerId ?? ""),
          )
        }
        options={[NO_PREVIEW_LABEL, ...strikeArmies.map((player) => player.factionName)]}
        size="sm"
        value={
          strikeArmies.find((player) => String(player.playerId) === previewedPlayerId)
            ?.factionName ?? NO_PREVIEW_LABEL
        }
      />
    ) : null;

  const gameId = parseAwbwGameId(gameLink);
  // Whether the link has been sent to be read since it last changed, which is
  // when a link that names no game is worth saying so.
  const [isGameLinkSent, setIsGameLinkSent] = useState(false);

  /** Fill the setup of the planner file `summary` from `game`. */
  function applyGame(
    game: AwbwGameSnapshot,
    summary: MovePlannerSummary,
    currentSeats: Record<number, SeatInput>,
  ) {
    const setup = setupFromAwbwGame(
      game,
      summary.players.map((player) => player.playerId),
      currentSeats,
      summary.powerStarCharges,
      summary.areaStrikeCoIds,
    );
    if (setup === null) {
      setFilledFrom(null);
      setError(`AWBW game ${game.gameId} has none of the armies in this planner file.`);
      return;
    }
    if (setup.mapId !== null) setMapId(setup.mapId);
    if (setup.firstPlayerId !== null) setFirstPlayerId(setup.firstPlayerId);
    setSeats(setup.seats);
    changePreview(setup.previewedPlayerId);
    reportFilled(
      game.armies.some((army) => army.funds === null)
        ? `Filled from game ${game.gameId}. Fog hides some funds, so enter them.`
        : `Filled from game ${game.gameId}.`,
    );
  }

  async function fillFromAwbwGame() {
    // A link that names no game is said once, when it is sent, rather than
    // after every key typed into it.
    setIsGameLinkSent(true);
    if (gameId === null) return;
    // A changed game link makes this read stale. A changed planner file does
    // too, when the game was to fill the file that was open. With no file
    // open, the game waits for the next file, so a file chosen during the read
    // is the one to fill.
    const fileChange = plannerFileChanges.current;
    const linkChange = gameLinkChanges.current;
    const hadPlanner = loadedPlanner.current !== null;
    const isStale = () =>
      linkChange !== gameLinkChanges.current ||
      (hadPlanner && fileChange !== plannerFileChanges.current);
    setError(null);
    setIsFillingFromGame(true);
    try {
      const game = await readGame(gameId);
      if (isStale()) return;
      const current = loadedPlanner.current;
      if (current) {
        applyGame(game, current.summary, seatsRef.current);
      } else {
        pendingGame.current = game;
        reportFilled(`Read game ${gameId}. Choose a move planner file from it to fill the setup.`);
      }
    } catch (cause) {
      if (isStale()) return;
      reportError(cause, "The AWBW game could not be read.");
    } finally {
      setIsFillingFromGame(false);
    }
  }

  const parsedMapId = Number.parseInt(mapId, 10);
  const isMapIdValid = /^\d+$/.test(mapId.trim()) && parsedMapId > 0;
  const invalidSeat = planner?.summary.players.find((player) => {
    const seat = seatFor(player.playerId);
    return !isWholeNumber(seat.funds) || !isStarCount(seat.powerStars);
  });
  const canOpenBoard =
    planner !== null && isMapIdValid && firstPlayerId !== "" && invalidSeat === undefined;

  async function openBoard() {
    if (!planner || !canOpenBoard) return;
    setError(null);
    setBoardFailure(null);
    try {
      setIsBoardRequested(true);
      const board = runner.loadMovePlanner(planner.data, {
        mapId: parsedMapId,
        firstPlayerId: Number(firstPlayerId),
        previewedPlayerId: previewedPlayerId === "" ? undefined : Number(previewedPlayerId),
        seats: planner.summary.players.map((player) =>
          seatSetup(player.playerId, seatFor(player.playerId), planner.summary.powerStarCharges),
        ),
      });
      const asked = ++boardsAsked.current;
      void board.outcome.then((outcome) => {
        // A board asked for since owns the page's word on the board.
        if (asked === boardsAsked.current && outcome.kind === "failed") {
          setBoardFailure(outcome.reason);
        }
      });
      await board.accepted;
      setBoardCount((count) => count + 1);
    } catch (cause) {
      setBoardFailure(cause instanceof Error ? cause.message : "The board could not be loaded.");
    }
  }

  function closeBoard() {
    boardsAsked.current += 1;
    runner.leaveBoard();
    setIsBoardRequested(false);
  }

  if (isBoardRequested) {
    return (
      <PlannerBoard
        boardCount={boardCount}
        failure={strikesError ?? boardFailure}
        isAfterStrikes={isAfterStrikes}
        luck={luck}
        onAfterStrikes={setIsAfterStrikes}
        onClose={closeBoard}
        onLuck={setLuck}
        preview={previewSelector}
        runner={runner}
        title={planner?.summary.name || `Map ${parsedMapId}`}
      />
    );
  }

  return (
    <Page>
      <VStack gap={6}>
        <PageHeader title="Plan a turn" />

        {engineFailure ? (
          <EngineFailedNotice
            failure={engineFailure}
            lost={plannerFile ? "Your file must be chosen and the board set up again." : undefined}
          />
        ) : error ? (
          <PlannerErrorNotice words={error} />
        ) : null}

        <StandbyBoard runner={runner} />
        <Grid align="start" gap={4} xstyle={styles.layout}>
          {planner ? null : (
            <Stack xstyle={styles.stage}>
              <BothSides />
            </Stack>
          )}
          <VStack as="section" aria-label="Planner setup" gap={4} xstyle={styles.setup}>
            <Card padding={4}>
              <VStack gap={4}>
                <VStack gap={2}>
                  <TextInput
                    autoCapitalize="none"
                    enterKeyHint="go"
                    hasAutoCorrect={false}
                    inputMode="url"
                    label="AWBW game"
                    onChange={(link) => {
                      gameLinkChanges.current += 1;
                      setIsGameLinkSent(false);
                      setGameLink(link);
                      setFilledFrom(null);
                      pendingGame.current = null;
                    }}
                    onEnter={() => void fillFromAwbwGame()}
                    placeholder="Game link or ID"
                    status={
                      isGameLinkSent && gameLink.trim() !== "" && gameId === null
                        ? { type: "error", message: "Enter an AWBW game link or game ID." }
                        : undefined
                    }
                    value={gameLink}
                  />
                  <Button
                    clickAction={fillFromAwbwGame}
                    isDisabled={gameLink.trim() === ""}
                    isLoading={isFillingFromGame}
                    label="Fill from AWBW game"
                    variant="secondary"
                  />
                  {filledFrom ? <Text type="supporting">{filledFrom}</Text> : null}
                </VStack>
                <FileInput
                  accept=".json"
                  changeAction={handlePlannerFileChange}
                  label="Planner file"
                  onChange={(files) =>
                    setPlannerFile(Array.isArray(files) ? (files[0] ?? null) : files)
                  }
                  value={plannerFile}
                  width="100%"
                />
                {planner ? (
                  <>
                    <VStack gap={1}>
                      <TextInput
                        enterKeyHint="go"
                        inputMode="numeric"
                        isRequired
                        label="AWBW map ID"
                        onChange={setMapId}
                        onEnter={() => void openBoard()}
                        status={
                          mapId !== "" && !isMapIdValid
                            ? { type: "error", message: "Enter a whole number." }
                            : undefined
                        }
                        value={mapId}
                      />
                    </VStack>
                    {previewSelector}
                    <Button
                      clickAction={openBoard}
                      isDisabled={!canOpenBoard}
                      label="Open the board"
                      variant="primary"
                    />
                  </>
                ) : null}
              </VStack>
            </Card>
          </VStack>
          {planner ? (
            <Grid aria-label="Army to plan" gap={2} role="group" xstyle={styles.armies}>
              {planner.summary.players.map((player) => (
                <ArmyRow
                  isPlanned={firstPlayerId === String(player.playerId)}
                  key={player.playerId}
                  onChange={(change) => updateSeat(player.playerId, change)}
                  onChangeCo={(coId) => changeCo(player.playerId, coId)}
                  onPlan={() => setFirstPlayerId(String(player.playerId))}
                  player={player}
                  seat={seatFor(player.playerId)}
                />
              ))}
            </Grid>
          ) : null}
        </Grid>
      </VStack>
    </Page>
  );
}

/**
 * The armies, map and turn of an AWBW game.
 *
 * Throws an error with a message for the player when the game cannot be read.
 */
async function readGame(gameId: number): Promise<AwbwGameSnapshot> {
  const result = await getAwbwGameFn({ data: { gameId } });
  switch (result.status) {
    case "found":
      return result.game;
    case "notFound":
      throw new Error(`AWBW has no game ${gameId}.`);
    case "rateLimited":
      throw new Error("Too many AWBW requests. Try again in a moment.");
    case "unavailable":
      throw new Error("AWBW did not answer. Try again later.");
  }
}

/** The powers that an army used, and the one that is on. */
function powerHistory(seat: SeatInput): string {
  const used = seat.powerUses === 1 ? "Used 1 power" : `Used ${seat.powerUses} powers`;
  const on =
    seat.powerOn === "cop"
      ? "normal power on"
      : seat.powerOn === "scop"
        ? "super power on"
        : "no power on";
  return `${used}, ${on}.`;
}

const SIDES = [
  { co: "andy", army: "os", side: "near", desk: [7, 7, 8, 7, 6, 6, 7, 8, 7, 6, 7, 6, 5] },
  { co: "olaf", army: "bm", side: "far", desk: [6, 7, 7, 6, 5, 6, 7, 6, 5, 6, 7, 7, 8] },
] as const;

/** In the board's place until there is one: the two sides the page moves for. */
function BothSides() {
  return (
    <VStack aria-hidden="true" gap={0} xstyle={styles.sides}>
      {SIDES.map(({ army, co, desk, side }) => (
        <Fragment key={army}>
          <VStack
            xstyle={styles.side(
              factionColorVar(army, "accent"),
              frontShape(desk, side),
              frontShape([3, 4, 3, 3, 2, 3], side),
            )}
          />
          <VStack xstyle={[styles.stand, side === "near" ? styles.standNear : styles.standFar]}>
            <CoArt coKey={co} facing={side === "near" ? "right" : "left"} x="0px" y={0} />
          </VStack>
        </Fragment>
      ))}
    </VStack>
  );
}

function isWholeNumber(value: string): boolean {
  return /^\d+$/.test(value.trim());
}

/** A star count, such as 3, 2.5 or 2,5. */
function isStarCount(value: string): boolean {
  return parseStars(value) !== null;
}

/**
 * One army of the plan, on its own ground: who leads it, its funds and its
 * power. The head is the key that plans its turn.
 */
function ArmyRow({
  isPlanned,
  onChange,
  onChangeCo,
  onPlan,
  player,
  seat,
}: {
  isPlanned: boolean;
  onChange: (change: Partial<SeatInput>) => void;
  onChangeCo: (coId: number) => void;
  onPlan: () => void;
  player: MovePlannerSummary["players"][number];
  seat: SeatInput;
}) {
  const code = player.factionCode;
  const team = teamLabel(player.team);
  return (
    <VStack gap={0} xstyle={armyGround.ground(code)}>
      <button
        aria-label={`Plan ${player.factionName}'s turn`}
        aria-pressed={isPlanned}
        onClick={onPlan}
        type="button"
        {...stylex.props(styles.armyHead, isPlanned && armyGround.head(code))}
      >
        <FactionCrest factionCode={code} size={14} />
        <b>{player.factionName}</b>
        {team ? <span>{team}</span> : null}
        {isPlanned ? <Icon icon={IconCheck} xstyle={styles.planned} /> : null}
      </button>
      <VStack gap={2} padding={3}>
        <Selector
          isLabelHidden
          label={`${player.factionName} CO`}
          onChange={(value) =>
            onChangeCo(coRoster.find((co) => co.displayName === value)?.awbwId ?? NO_CO_ID)
          }
          options={CO_OPTIONS}
          size="sm"
          value={coRoster.find((co) => co.awbwId === seat.coId)?.displayName ?? NO_CO_LABEL}
        />
        <HStack gap={2}>
          <TextInput
            inputMode="numeric"
            label="Funds"
            onChange={(funds) => onChange({ funds })}
            size="sm"
            status={
              isWholeNumber(seat.funds)
                ? undefined
                : { type: "error", message: "Enter a whole number." }
            }
            value={seat.funds}
          />
          <TextInput
            inputMode="decimal"
            label="Power stars"
            onChange={(powerStars) => onChange({ powerStars, importedCharge: undefined })}
            size="sm"
            status={
              isStarCount(seat.powerStars)
                ? undefined
                : { type: "error", message: "Enter a number of stars." }
            }
            value={seat.powerStars}
          />
        </HStack>
        {seat.powerUses > 0 || seat.powerOn !== "none" ? (
          <Text type="supporting">{powerHistory(seat)}</Text>
        ) : null}
      </VStack>
    </VStack>
  );
}

/** The board's canvas, held off screen so the engine is ready when a board is asked for. */
function StandbyBoard({ runner }: { runner: GameRunner }) {
  const { canvasContainerRef } = useCanvasCourierSurface({
    host: runner.host,
    canvasClassName: stylex.props(styles.standbyCanvas).className ?? "",
  });
  return <Stack aria-hidden="true" ref={canvasContainerRef} xstyle={styles.standby} />;
}

const styles = stylex.create({
  layout: {
    gridTemplateColumns: {
      default: "minmax(0, 1fr)",
      [pageLayout.desktopMedia]: "minmax(0, 1fr) 340px",
    },
  },
  stage: {
    position: "relative",
    aspectRatio: "3 / 2",
  },
  // Beside the armies on a desk, and before them on a phone.
  setup: {
    gridColumn: { default: null, [pageLayout.desktopMedia]: "2" },
    gridRow: { default: null, [pageLayout.desktopMedia]: "1" },
  },
  armies: {
    gridTemplateColumns: "repeat(auto-fill, minmax(min(280px, 100%), 1fr))",
  },
  armyHead: {
    display: "flex",
    alignItems: "center",
    gap: "8px",
    minBlockSize: "44px",
    paddingInline: "12px",
    borderStyle: "none",
    backgroundColor: awbrnVars.paperWell,
    color: awbrnVars.textOnInkStrong,
    fontFamily: "inherit",
    fontSize: awbrnVars.text15,
    textAlign: "start",
    cursor: "pointer",
    outlineColor: "currentColor",
    outlineOffset: "-4px",
    outlineStyle: { default: "none", ":focus-visible": "solid" },
    outlineWidth: "2px",
  },
  planned: {
    marginInlineStart: "auto",
  },
  standby: {
    position: "fixed",
    insetBlockStart: 0,
    insetInlineStart: "-10000px",
    inlineSize: "960px",
    blockSize: "640px",
    visibility: "hidden",
    pointerEvents: "none",
  },
  standbyCanvas: {
    display: "block",
    width: "100%",
    height: "100%",
  },
  sides: {
    position: "absolute",
    inset: 0,
    overflow: "hidden",
    backgroundColor: awbrnVars.ink800,
  },
  side: (color: string, desk: string, phone: string) => ({
    position: "absolute",
    inset: 0,
    backgroundColor: color,
    clipPath: { default: desk, [pageLayout.phoneMedia]: phone },
  }),
  stand: {
    position: "absolute",
    insetBlockStart: { default: "22%", [pageLayout.phoneMedia]: "18%" },
    inlineSize: 0,
    blockSize: 0,
  },
  standNear: { insetInlineStart: { default: "22%", [pageLayout.phoneMedia]: "24%" } },
  standFar: { insetInlineStart: { default: "78%", [pageLayout.phoneMedia]: "76%" } },
});
