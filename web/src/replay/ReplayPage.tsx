import { Banner } from "@astryxdesign/core/Banner";
import { useAnnounce } from "@astryxdesign/core/hooks";
import { Text } from "@astryxdesign/core/Text";
import { Icon } from "@astryxdesign/core/Icon";
import { HStack, Stack } from "@astryxdesign/core/Stack";
import { radiusVars, spacingVars } from "@astryxdesign/core/theme/tokens.stylex";
import * as stylex from "@stylexjs/stylex";
import { useQuery } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { useEffect, useMemo, useRef, useState } from "react";
import { resolveAwbwUsername } from "#/awbw/api.ts";
import { useCanvasCourierSurface } from "#/canvas_courier/index.ts";
import { EngineFailedNotice } from "#/components/FailureNotices.tsx";
import { unitSpriteStyle } from "#/components/game_sprites.ts";
import { useEngineFailure, useReplayRunner } from "#/engine/runtime_context.tsx";
import { useGameStore } from "#/engine/store.ts";
import { getFactionByCode } from "#/factions.ts";
import type { ArmyView } from "#/matches/components/Armies.tsx";
import { useBoardMap } from "#/matches/components/BoardControls.tsx";
import { InkIconKey } from "#/matches/components/MatchFrame.tsx";
import { viewpointLabel, ViewpointSelector } from "#/matches/components/ViewpointSelector.tsx";
import type { LogBoundary } from "#/matches/components/turn_log.ts";
import { awbrnVars } from "#/themes/awbrnTokens.stylex.ts";
import { Button } from "#/ui/Button.tsx";
import { ProblemBanner } from "#/ui/EmptySheet.tsx";
import { IconBack, IconClose, IconUpload } from "#/ui/icons.tsx";
import { Page } from "#/ui/Page.tsx";
import { pageLayout } from "#/ui/pageLayout.stylex.ts";
import { handPlannerFile, isMovePlannerText } from "#/planner/planner_handoff.ts";
import { readArchiveOutline } from "./archive_outline.ts";
import { ReplayScreen } from "./ReplayScreen.tsx";

interface AwbwMapSummary {
  name: string;
  width: number;
  height: number;
}

/** The AWBW map an archive was played on: its name and size. */
async function fetchAwbwMap(mapId: number): Promise<AwbwMapSummary | null> {
  const response = await fetch(`/api/awbw/map/${mapId}`);
  // A busy gateway is worth asking again; the query's retries do that.
  if (response.status === 503) throw new Error("AWBW is busy");
  if (!response.ok) return null;
  const payload = (await response.json()) as {
    Name?: string;
    "Size X"?: number;
    "Size Y"?: number;
  };
  if (typeof payload.Name !== "string") return null;
  return {
    name: payload.Name,
    width: payload["Size X"] ?? 0,
    height: payload["Size Y"] ?? 0,
  };
}

const FILE_LOST = "A file you chose must be chosen again.";

/** The replay viewer for an AWBW .zip or AWBRN .json archive, read on this device. */
export function ReplayPage() {
  const playerRoster = useGameStore((state) => state.playerRoster);
  const boardMap = useBoardMap();
  const isFogged = useGameStore((state) => state.replayFog);
  const replayViewpoint = useGameStore((state) => state.replayViewpoint);
  const runner = useReplayRunner();
  const engineFailure = useEngineFailure(runner);
  const fileRef = useRef<HTMLInputElement>(null);
  const [playerNames, setPlayerNames] = useState<Record<number, string>>({});
  const [replayError, setReplayError] = useState<string | null>(null);
  // A file that could not be read, and why.
  const [refused, setRefused] = useState<{ name: string; reason: string } | null>(null);
  // A move planner file chosen here, which the planner can open.
  const [plannerFile, setPlannerFile] = useState<File | null>(null);
  const navigate = useNavigate();
  const announce = useAnnounce();
  const [isLoading, setIsLoading] = useState(false);
  const [outline, setOutline] = useState<LogBoundary[] | null>(null);
  const loadCount = useRef(0);
  // Counts the files chosen, so a file read after a later one was chosen is
  // let go of.
  const fileChoices = useRef(0);
  const mapId = playerRoster?.mapId ?? null;
  const { data: awbwMap } = useQuery({
    queryKey: ["awbw", "map", mapId],
    queryFn: () => fetchAwbwMap(mapId ?? 0),
    enabled: mapId !== null && mapId > 0,
    staleTime: Infinity,
  });

  function refuse(file: File, error: unknown) {
    const reason = error instanceof Error ? error.message : "The file could not be read.";
    setRefused({ name: file.name, reason });
  }

  function closeReplay() {
    // What the archive still has to say is not the page's any more.
    fileChoices.current += 1;
    loadCount.current += 1;
    runner.leaveBoard();
    setReplayError(null);
    setOutline(null);
  }

  async function loadFile(file: File | null) {
    if (!file) return;
    runner.leaveBoard();
    setReplayError(null);
    setRefused(null);
    setPlannerFile(null);
    const choice = ++fileChoices.current;
    // A file chosen while an archive loads takes the page over; the archive
    // let go of leaves the loading state to it.
    setIsLoading(false);
    // A planner file is JSON too, and the engine would say only which field
    // of an archive it lacks. It is named for what it is instead.
    if (file.name.toLowerCase().endsWith(".json")) {
      let isPlanner: boolean;
      try {
        isPlanner = isMovePlannerText(await file.text());
      } catch (error) {
        if (choice !== fileChoices.current) return;
        refuse(file, error);
        console.error("Error reading file:", error);
        if (fileRef.current) fileRef.current.value = "";
        return;
      }
      // Another file was chosen while this one was read.
      if (choice !== fileChoices.current) return;
      if (isPlanner) {
        setPlannerFile(file);
        announce(plannerFileWords(file));
        if (fileRef.current) fileRef.current.value = "";
        return;
      }
    }
    setIsLoading(true);
    setOutline(null);
    // The outline is read beside the engine, not after it, so the day ticks
    // and the log are there as soon as the board is.
    loadCount.current += 1;
    const load = loadCount.current;
    void file
      .arrayBuffer()
      .then((buffer) => readArchiveOutline(new Uint8Array(buffer)))
      .then((read) => {
        if (load === loadCount.current) setOutline(read);
      })
      // A file that cannot be read is the board's to report, below.
      .catch(() => {});
    // A file chosen after this one owns the page: this one is not sent once
    // it is superseded, and does not report on its way out.
    const isCurrent = () => choice === fileChoices.current;
    try {
      const board = runner.loadReplay(file);
      // The archive was read, but its board could not be loaded: no board
      // opens to show the replay on, so the file's own notice says why.
      void board.outcome.then((outcome) => {
        if (isCurrent() && outcome.kind === "failed") {
          setRefused({ name: file.name, reason: outcome.reason });
        }
      });
      await board.accepted;
    } catch (error) {
      if (!isCurrent()) return;
      refuse(file, error);
      console.error("Error loading replay:", error);
    } finally {
      if (isCurrent()) {
        setIsLoading(false);
        if (fileRef.current) fileRef.current.value = "";
      }
    }
  }

  // The archive names seats by AWBW user; the names are looked up once each.
  useEffect(() => {
    let canceled = false;
    if (!playerRoster) {
      setPlayerNames({});
      return () => {
        canceled = true;
      };
    }

    const activeUserIds = new Set(playerRoster.players.map((player) => player.userId));
    // The roster is sent again for every moment a drag crosses. Names that
    // all still stand keep their object, so the page is not drawn twice.
    setPlayerNames((previous) => {
      const kept = Object.entries(previous).filter(([userId]) => activeUserIds.has(Number(userId)));
      return kept.length === Object.keys(previous).length ? previous : Object.fromEntries(kept);
    });
    void Promise.all(
      playerRoster.players.map(async (player) => {
        const username = await resolveAwbwUsername(player.userId);
        if (!username || canceled) return;
        setPlayerNames((previous) =>
          previous[player.userId] === username
            ? previous
            : { ...previous, [player.userId]: username },
        );
      }),
    );

    return () => {
      canceled = true;
    };
  }, [playerRoster]);

  const views = useMemo<ArmyView[]>(
    () =>
      (playerRoster?.players ?? []).map((player) => ({
        army: {
          entry: player,
          hasLiveStats: true,
          isActive: !player.eliminated && playerRoster?.activePlayerId === player.playerId,
          name: playerNames[player.userId] ?? `Player ${player.turnOrder + 1}`,
          // An AWBW player, with no profile here.
          userId: null,
        },
        isViewer: false,
        clock: null,
        onFactionChange: (factionId: number) => {
          void runner
            .setPlayerDisplayFaction(
              player.playerId,
              factionId === getFactionByCode(player.actualFactionCode)?.id ? null : factionId,
            )
            .catch((error: unknown) => {
              setReplayError(
                error instanceof Error ? error.message : "Faction depiction failed to update.",
              );
            });
        },
      })),
    [playerNames, playerRoster, runner],
  );

  const fileInput = (
    <input
      accept=".zip,.json"
      aria-label="Load a replay"
      onChange={(event) => void loadFile(event.currentTarget.files?.[0] ?? null)}
      ref={fileRef}
      // The visible keys open it.
      tabIndex={-1}
      type="file"
      {...stylex.props(styles.fileInput)}
    />
  );
  const chooseFile = () => fileRef.current?.click();

  if (playerRoster) {
    const map =
      awbwMap && awbwMap.width > 0 ? { width: awbwMap.width, height: awbwMap.height } : boardMap;
    return (
      <>
        {fileInput}
        <ReplayScreen
          archiveKey={
            <InkIconKey icon={IconUpload} label="Load another replay" onPress={chooseFile} />
          }
          back={
            <Button
              icon={<Icon icon={IconBack} size="lg" />}
              isIconOnly
              label="Close the replay"
              onClick={closeReplay}
              variant="ghost"
              xstyle={styles.back}
            />
          }
          closeKey={<InkIconKey icon={IconClose} label="Close the replay" onPress={closeReplay} />}
          error={replayError}
          lostOnReload={FILE_LOST}
          locatorSrc={mapId ? `/api/awbw/smallmap/${mapId}` : null}
          map={map}
          outline={outline}
          runner={runner}
          title={awbwMap?.name ?? `Game ${playerRoster.matchId}`}
          // In fog every seat saw a different board; any of them can be
          // watched now.
          viewingAs={
            isFogged
              ? viewpointLabel(
                  replayViewpoint,
                  views.map((view) => view.army),
                )
              : undefined
          }
          viewpoint={
            isFogged ? (
              <ViewpointSelector
                armies={views.map((view) => view.army)}
                onChange={(playerId, followsActivePlayer) => {
                  void runner
                    .setReplayViewpoint(playerId, followsActivePlayer)
                    .catch((error: unknown) => {
                      console.error("Error changing the replay viewpoint:", error);
                    });
                }}
                viewpoint={replayViewpoint}
              />
            ) : undefined
          }
          views={views}
        />
      </>
    );
  }

  return (
    <Page>
      {fileInput}
      <StandbyBoard runner={runner} />
      {plannerFile ? (
        // A notice, not a problem: the file is fine, only for another page.
        // The page's own key chooses another file.
        <Banner
          description={plannerFileWords(plannerFile)}
          endContent={
            <Button
              label="Open in the planner"
              onClick={() => {
                handPlannerFile(plannerFile);
                void navigate({ to: "/planner" });
              }}
              size="sm"
              variant="secondary"
            />
          }
          isDismissable
          onDismiss={() => setPlannerFile(null)}
          status="info"
          title="This is a move planner file"
          xstyle={styles.column}
        />
      ) : null}
      {engineFailure ? (
        <Stack xstyle={styles.column}>
          <EngineFailedNotice failure={engineFailure} lost={FILE_LOST} />
        </Stack>
      ) : refused ? (
        // The page's own key chooses another file.
        <ProblemBanner
          description={refused.reason}
          title={`${refused.name} could not be opened`}
          xstyle={styles.column}
        />
      ) : null}
      <section
        aria-labelledby="load-replay"
        onDragOver={(event) => event.preventDefault()}
        onDrop={(event) => {
          event.preventDefault();
          void loadFile(event.dataTransfer.files[0] ?? null);
        }}
        {...stylex.props(styles.column, styles.empty)}
      >
        <HStack as="span" aria-hidden="true" xstyle={styles.art}>
          {/* Raw span: the two units are inline atlas crops. */}
          <span style={unitSpriteStyle("infantry", "os", 2) ?? undefined} />
          <span style={unitSpriteStyle("mech", "bm", 2) ?? undefined} />
        </HStack>
        <h1 id="load-replay" {...stylex.props(styles.title)}>
          Load a replay
        </h1>
        <Text color="inherit" type="inherit" xstyle={styles.formats}>
          .zip · .json
        </Text>
        <Button
          icon={<Icon icon={IconUpload} />}
          isLoading={isLoading}
          label="Choose file"
          onClick={chooseFile}
          size="lg"
          variant="primary"
        />
      </section>
    </Page>
  );
}

/**
 * The board's canvas, held off screen while there is no archive, so the engine
 * is ready by the time a file is chosen.
 */
function StandbyBoard({ runner }: { runner: ReturnType<typeof useReplayRunner> }) {
  const { canvasContainerRef } = useCanvasCourierSurface({
    host: runner.host,
    canvasClassName: stylex.props(styles.standbyCanvas).className ?? "",
  });
  return <Stack aria-hidden="true" ref={canvasContainerRef} xstyle={styles.standby} />;
}

const styles = stylex.create({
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
  fileInput: {
    position: "absolute",
    inlineSize: "1px",
    blockSize: "1px",
    overflow: "hidden",
    clipPath: "inset(50%)",
    whiteSpace: "nowrap",
  },
  back: {
    inlineSize: "44px",
    minInlineSize: "44px",
    blockSize: "44px",
    paddingInline: 0,
    color: awbrnVars.textOnInkStrong,
  },
  // The drop zone and what is said about the file chosen in it share one
  // column, centered in the page's.
  column: {
    inlineSize: "100%",
    maxInlineSize: "560px",
    marginInline: "auto",
  },
  empty: {
    display: "grid",
    justifyItems: "center",
    alignContent: "center",
    gap: spacingVars["--spacing-3"],
    minBlockSize: {
      default: "260px",
      [pageLayout.phoneMedia]: "220px",
    },
    paddingBlock: "40px",
    paddingInline: spacingVars["--spacing-6"],
    borderColor: awbrnVars.ink600,
    borderRadius: radiusVars["--radius-container"],
    borderStyle: "dashed",
    borderWidth: "1.5px",
    backgroundColor: awbrnVars.ink950,
    color: awbrnVars.textOnInk,
    textAlign: "center",
  },
  art: {
    alignItems: "flex-end",
    gap: spacingVars["--spacing-4"],
  },
  title: {
    margin: 0,
    color: awbrnVars.textOnInkStrong,
    fontSize: awbrnVars.textTitle,
    fontStretch: "125%",
    fontWeight: 900,
    lineHeight: 1.05,
    letterSpacing: "-0.025em",
  },
  formats: {
    color: awbrnVars.textOnInkSecondary,
    fontFamily: awbrnVars.fontFigure,
    fontSize: awbrnVars.text12_5,
    fontStretch: "87.5%",
  },
});

/** What a chosen move planner file is, and where it opens. */
function plannerFileWords(file: File): string {
  return `${file.name} is a move planner file, not a replay. The planner can open it.`;
}
