import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, notFound, useBlocker, useNavigate } from "@tanstack/react-router";
import { useEffect, useEffectEvent, useMemo, useRef, useState } from "react";
import { useActor } from "#/auth/useActor.ts";
import { useCanvasCourierSurface } from "#/canvas_courier/index.ts";
import { EngineFailedNotice } from "#/components/FailureNotices.tsx";
import { useEngineFailure, useMapEditorRunner } from "#/engine/runtime_context.tsx";
import { ArmyLedger } from "#/maps/editor/ArmyLedger.tsx";
import { BoardWell } from "#/maps/editor/BoardWell.tsx";
import { BrushTray } from "#/maps/editor/BrushTray.tsx";
import { SendSheet } from "#/maps/editor/SendSheet.tsx";
import { isField } from "#/canvas_courier/index.ts";
import { useEditorShortcuts } from "#/maps/editor/useEditorShortcuts.ts";
import { useMapEditor, type MapEditorSource } from "#/maps/editor/useMapEditor.ts";
import { MapPicture } from "#/maps/components/MapPicture.tsx";
import { MapRankMedal } from "#/maps/components/MapRankMedal.tsx";
import { mapEditGrant } from "#/maps/map_authz.ts";
import {
  brushForArmy,
  brushKey,
  ERASE_CELL,
  isDirty,
  LIFT_CELL,
  nameProblem,
  problemArmy,
  problems as listProblems,
  problemTiles,
  saveFailure,
  saveKey,
  savesAsNewMap,
  stepBrush,
  tabOfBrush,
  trayCells,
  type BrushTab,
  type EditorProblem,
  type SaveFailure,
  type SaveIntent,
} from "#/maps/map_editor.ts";
import { mapScreenshotSize } from "#/maps/map_screenshot.ts";
import { mapKeys } from "#/maps/maps.keys.ts";
import { saveMapFn } from "#/maps/maps.functions.ts";
import {
  mapQueryOptions,
  mapQuotaNoticeQueryOptions,
  mapRevisionQueryOptions,
} from "#/maps/maps.queries.ts";
import { MAP_EDITOR_DEFAULT_SIZE, MAP_NAME_MAX, type MapCatalogEntry } from "#/maps/schemas.ts";
import { armyGround } from "#/ui/army.ts";
import { RouterButton } from "#/ui/links.tsx";
import { IconAlert, IconBack, IconFork } from "#/ui/icons.tsx";
import { ShellMode } from "#/ui/ShellMode.tsx";
import type { Brush, PaletteCell } from "#/wasm/awbrn_wasm.js";
import { css } from "#styled/css";
import { PHONE_QUERY } from "#/ui/layout.ts";

export function MapEditorPage({ mapId, startFrom }: { mapId?: string; startFrom?: string }) {
  const sourceMapId = mapId ?? startFrom ?? null;
  const sourceMap = useQuery({
    ...mapQueryOptions(sourceMapId ?? ""),
    enabled: sourceMapId !== null,
  });
  // Read once, at mount: a window narrowed later must not unmount the board.
  const [isPhone, setIsPhone] = useState<boolean | null>(null);
  useEffect(() => {
    setIsPhone(window.matchMedia(PHONE_QUERY).matches);
  }, []);

  if (isPhone === null) return null;
  if (isPhone) return <EditorPhoneFallback map={sourceMap.data ?? null} />;
  // Each source opens a fresh editor, so nothing of one map carries into the next.
  return (
    <MapEditor
      entry={sourceMap.data}
      entryError={sourceMap.error}
      key={`${mapId ?? ""}:${startFrom ?? ""}`}
      mapId={mapId}
      sourceMapId={sourceMapId}
    />
  );
}

function MapEditor({
  entry: liveEntry,
  entryError,
  mapId,
  sourceMapId,
}: {
  /** Null for a map that does not exist; undefined until it is read. */
  entry: MapCatalogEntry | null | undefined;
  entryError: Error | null;
  mapId: string | undefined;
  sourceMapId: string | null;
}) {
  const actor = useActor();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const runner = useMapEditorRunner();
  const engineFailure = useEngineFailure(runner);
  const { canvasContainerRef, surfaceRef } = useCanvasCourierSurface({
    host: runner.host,
    canvasClassName: css(styles.canvas) ?? "",
  });

  // The map as it was when the board opened; a later refetch never reopens it.
  const [entry, setEntry] = useState<MapCatalogEntry | null>(null);
  const [name, setName] = useState("");
  const [savedAt, setSavedAt] = useState({ historyId: 0, name: "" });
  useEffect(() => {
    if (!liveEntry || entry !== null) return;
    setEntry(liveEntry);
    const isRevise = mapId !== undefined && mapEditGrant(liveEntry, actor) !== null;
    const opened = isRevise ? liveEntry.name : `${liveEntry.name} (fork)`;
    setName(opened);
    setSavedAt({ historyId: 0, name: opened });
  }, [actor, entry, liveEntry, mapId]);
  const revision = useQuery({
    ...mapRevisionQueryOptions(entry?.mapId ?? "", entry?.revision ?? 0),
    enabled: entry !== null,
  });
  const source = useMemo<MapEditorSource | null>(() => {
    if (sourceMapId === null) return { document: null, ...MAP_EDITOR_DEFAULT_SIZE };
    return revision.data ? { document: revision.data, ...MAP_EDITOR_DEFAULT_SIZE } : null;
  }, [revision.data, sourceMapId]);

  const intent: SaveIntent =
    sourceMapId === null
      ? "create"
      : mapId !== undefined && entry !== null && mapEditGrant(entry, actor) !== null
        ? "revise"
        : "fork";
  const [recovered, setRecovered] = useState(false);
  const saveIntent: SaveIntent = recovered ? "fork" : intent;

  const [factionCode, setFactionCode] = useState("os");
  const editor = useMapEditor({ factionCode, runner, source });
  const state = editor.sourceReady ? editor.state : null;

  const nameRef = useRef<HTMLInputElement>(null);
  const [nameError, setNameError] = useState<string | null>(null);
  const [failure, setFailure] = useState<SaveFailure | null>(null);
  // A limit the account is already at, shown before anything is drawn. The
  // failure of a save, once there is one, says more and takes its place.
  const quota = useQuery({
    ...mapQuotaNoticeQueryOptions(saveIntent !== "revise"),
    enabled: actor !== null && (sourceMapId === null || entry !== null),
  });
  const quotaFailure: SaveFailure | null = quota.data?.notice
    ? { kind: "limit", reason: quota.data.notice }
    : null;

  const [tab, setTab] = useState<BrushTab>("terrain");
  const [isKeysOpen, setIsKeysOpen] = useState(false);
  const [step, setStep] = useState(0);
  const [hqTurn, setHqTurn] = useState(0);

  const roster = state?.roster ?? [];
  // The ledger offers the roster and every army that holds pieces on the board.
  const isSelectable = (faction: string) =>
    roster.includes(faction) || (state?.armies.some((army) => army.faction === faction) ?? false);
  const isChosenSelectable = isSelectable(factionCode);
  const firstArmy = roster[0];
  useEffect(() => {
    if (firstArmy !== undefined && !isChosenSelectable) setFactionCode(firstArmy);
  }, [firstArmy, isChosenSelectable]);

  const cells = useMemo(
    () => trayCells(tab, editor.palette, editor.neutralPalette),
    [editor.neutralPalette, editor.palette, tab],
  );
  const brushes = useMemo(() => cells.filter((cell) => cell !== null), [cells]);
  const loaded = state?.brush ?? null;
  const loadedKey = loaded === null ? null : brushKey(loaded);

  // A brush loaded from the board brings its tab and its army with it.
  const followBrush = useEffectEvent(() => {
    if (loaded === null) return;
    if (!brushes.some((cell) => brushKey(cell.brush) === loadedKey)) setTab(tabOfBrush(loaded));
    const faction = "faction" in loaded ? loaded.faction : undefined;
    if (faction !== undefined && isSelectable(faction)) setFactionCode(faction);
  });
  useEffect(() => followBrush(), [loadedKey]);

  const isPristine = intent === "create" && state?.historyId === 0;
  const problems = useMemo(
    () => (state ? listProblems(state, isPristine) : []),
    [isPristine, state],
  );
  const focusedAt = problems.length === 0 ? 0 : Math.min(step, problems.length - 1);
  const focused: EditorProblem | null = problems[focusedAt] ?? null;
  const ringed = problemTiles(focused);
  const turn = ringed.length > 0 ? hqTurn % ringed.length : 0;
  // The view moves only on an explicit step; an edit that changes the ring leaves it be.
  const [jumps, setJumps] = useState(0);
  const jumped = useRef(0);
  const sendRing = useEffectEvent(() => {
    if (!editor.sourceReady) return;
    editor.focusTiles([...ringed.slice(turn), ...ringed.slice(0, turn)], jumps !== jumped.current);
    jumped.current = jumps;
  });
  const ringKey = JSON.stringify([editor.sourceReady, ringed, turn, jumps]);
  useEffect(() => sendRing(), [ringKey]);

  const stepProblem = (by: 1 | -1) => {
    if (problems.length === 0) return;
    setHqTurn(0);
    setStep((focusedAt + by + problems.length) % problems.length);
    setJumps((count) => count + 1);
  };
  const focusProblem = (match: (problem: EditorProblem) => boolean) => {
    const at = problems.findIndex(match);
    if (at === -1) return;
    setStep(at);
    setJumps((count) => count + 1);
  };

  const choose = (faction: string) => {
    setFactionCode(faction);
    if (loaded !== null) {
      const recolored = brushForArmy(loaded, faction);
      if (recolored !== loaded) editor.setBrush(recolored);
    }
  };
  const load = (faction: string, property: "hq" | "base", kind: EditorProblem["kind"]) => {
    setFactionCode(faction);
    editor.setBrush({ kind: "property", property, faction });
    setTab("buildings");
    setIsKeysOpen(false);
    focusProblem(
      (problem) => problem.kind === kind && "faction" in problem && problem.faction === faction,
    );
  };

  const boardCanvas = () => surfaceRef.current?.querySelector("canvas") ?? null;
  const focusBoard = () => boardCanvas()?.focus({ preventScroll: true });
  const toggleKeys = (isOpen: boolean) => {
    setIsKeysOpen(isOpen);
    if (!isOpen) focusBoard();
  };
  // A click on a key hands the keyboard back to the board. A key that opens a
  // menu, and the menu itself, leave it to the menu (see `MenuKey`).
  const onPageClick = (event: React.MouseEvent) => {
    const target = event.target;
    if (event.detail === 0 || isField(target)) return;
    if (target instanceof Element && target.closest('[role="dialog"], [aria-haspopup]')) return;
    focusBoard();
  };

  const isUnsaved = state !== null && isDirty(state, savedAt, name);
  useBlocker({
    // A crash has lost the changes already.
    disabled: !isUnsaved || engineFailure !== null,
    enableBeforeUnload: true,
    shouldBlockFn: () => !window.confirm("Discard unsaved changes?"),
  });
  const save = useMutation({
    mutationFn: async () => {
      const trimmed = name.trim();
      const document = await editor.readDocument(trimmed, entry?.author ?? "");
      if (saveIntent === "revise" && mapId !== undefined && entry !== null) {
        return saveMapFn({
          data: {
            mapId,
            expectedRevision: entry.revision,
            expectedName: entry.name,
            name: trimmed,
            document,
          },
        });
      }
      return saveMapFn({ data: { name: trimmed, document } });
    },
    onMutate: () => setFailure(null),
    onSuccess: async (result) => {
      await queryClient.invalidateQueries({ queryKey: mapKeys.all });
      await navigate({ ignoreBlocker: true, params: { mapId: result.mapId }, to: "/maps/$mapId" });
    },
    onError: (error) => {
      const next = saveFailure(error);
      setFailure(next);
      if (savesAsNewMap(next) && !recovered) {
        setRecovered(true);
        setName((current) => `${current.trim()} (fork)`);
      }
    },
  });
  useEditorShortcuts({
    armies: roster,
    canvas: boardCanvas,
    cells: brushes,
    isEnabled: state !== null && !save.isPending,
    isKeysOpen,
    loadedBrush: loaded,
    onArmyChange: choose,
    onKeysToggle: toggleKeys,
    onSelect: editor.setBrush,
    onStepProblem: stepProblem,
    onTabChange: (next) => {
      setIsKeysOpen(false);
      setTab(next);
    },
    tab,
  });

  const submit = () => {
    const problem = nameProblem(name, MAP_NAME_MAX);
    setNameError(problem);
    if (problem !== null) {
      nameRef.current?.focus();
      return;
    }
    save.mutate();
  };

  const findCell = (brush: Brush): PaletteCell | null => {
    const key = brushKey(brush);
    const all = [
      ...(editor.palette?.terrain ?? []),
      ...(editor.palette?.units ?? []),
      ...(editor.neutralPalette?.terrain ?? []),
      ERASE_CELL,
      LIFT_CELL,
    ];
    return all.find((cell) => brushKey(cell.brush) === key) ?? null;
  };
  const fillCells = (editor.neutralPalette?.terrain ?? []).filter(
    (cell) => cell.brush.kind === "terrain",
  );
  const neutralCity = editor.neutralPalette?.terrain.find(
    (cell) => cell.brush.kind === "property" && cell.brush.property === "city",
  )?.spriteIndex;
  const railRef = useRef<HTMLElement>(null);

  // Until the board opens, a source that is gone or unreadable is the route's
  // to show. After that, a failed refetch leaves the open board alone.
  if (!editor.sourceReady) {
    if (entryError) throw entryError;
    if (liveEntry === null) throw notFound();
    if (revision.isError) throw revision.error;
  }
  return (
    <>
      <ShellMode mode="pushed" />
      {/* A save reads the board once, so nothing may change it while one is out.
          A crash leaves the save unanswered, and its notice must take a press. */}
      <div
        inert={save.isPending && engineFailure === null}
        onClick={onPageClick}
        className={css(styles.page)}
      >
        <BoardWell
          canvasContainerRef={canvasContainerRef}
          fillCells={fillCells}
          notice={
            engineFailure ? (
              <EngineFailedNotice
                failure={engineFailure}
                lost={isUnsaved ? "Your unsaved changes are lost." : undefined}
              />
            ) : null
          }
          onFill={editor.fill}
          onMenuDone={focusBoard}
          onResize={editor.resize}
          onRoster={editor.setRoster}
          onSelect={editor.setBrush}
          onSymmetry={editor.setSymmetry}
          runner={runner}
          state={state}
          surfaceRef={surfaceRef}
        />
        <aside ref={railRef} className={css(styles.rail, armyGround)} data-army={factionCode}>
          <EditorHead
            entry={entry}
            intent={intent}
            name={name}
            nameError={nameError}
            nameRef={nameRef}
            onName={(next) => {
              setName(next);
              if (nameError !== null) setNameError(nameProblem(next, MAP_NAME_MAX));
            }}
          />
          {state ? (
            <ArmyLedger
              chosen={factionCode}
              focused={focused}
              focusedArmy={problemArmy(focused)}
              isPristine={isPristine}
              neutralCity={neutralCity}
              onChoose={choose}
              onLoadBase={(faction) => load(faction, "base", "no-build")}
              onLoadHq={(faction) => load(faction, "hq", "no-hq")}
              onStepHqs={(faction) => {
                const isFocused = focused?.kind === "extra-hq" && focused.faction === faction;
                if (isFocused) {
                  setHqTurn((current) => current + 1);
                  setJumps((count) => count + 1);
                } else {
                  setHqTurn(0);
                  focusProblem(
                    (problem) => problem.kind === "extra-hq" && problem.faction === faction,
                  );
                }
              }}
              railRef={railRef}
              state={state}
            />
          ) : null}
          {state ? (
            <BrushTray
              cells={cells}
              isKeysOpen={isKeysOpen}
              loaded={loaded === null ? null : { brush: loaded, cell: findCell(loaded) }}
              onKeysToggle={toggleKeys}
              onSelect={editor.setBrush}
              onStep={(by) => {
                const next = stepBrush(brushes, loaded, by);
                if (next !== null) editor.setBrush(next);
              }}
              onTabChange={setTab}
              tab={tab}
            />
          ) : null}
          <span data-spacer="" className={css(styles.spacer)} />
          <SendSheet
            canRedo={state?.canRedo ?? false}
            canUndo={state?.canUndo ?? false}
            failure={failure ?? quotaFailure}
            focusedAt={focusedAt}
            isPristine={isPristine}
            isSaving={save.isPending}
            latestHref={mapId === undefined ? null : `/maps/${mapId}`}
            notice={engineFailure ? null : editor.error}
            onRedo={editor.redo}
            onRetry={submit}
            onSave={submit}
            onStep={stepProblem}
            onUndo={editor.undo}
            problems={problems}
            saveKey={
              state === null || engineFailure !== null
                ? { ...saveKey(saveIntent, false), isInert: true }
                : saveKey(saveIntent, isUnsaved)
            }
            unranks={
              saveIntent === "revise" && state?.boardChanged === true ? (entry?.rank ?? null) : null
            }
          />
        </aside>
      </div>
    </>
  );
}

function EditorHead({
  entry,
  intent,
  name,
  nameError,
  nameRef,
  onName,
}: {
  entry: MapCatalogEntry | null;
  intent: SaveIntent;
  name: string;
  nameError: string | null;
  nameRef: React.Ref<HTMLInputElement>;
  onName: (name: string) => void;
}) {
  return (
    <div className={css(styles.head)}>
      <Link aria-label="Maps" title="Maps" to="/maps" className={css(styles.back)}>
        <IconBack size={20} />
      </Link>
      <div className={css(styles.headMain)}>
        <input
          aria-describedby={nameError === null ? undefined : "map-name-error"}
          aria-invalid={nameError !== null || undefined}
          aria-label="Map name"
          onChange={(event) => onName(event.target.value)}
          placeholder="Name"
          ref={nameRef}
          value={name}
          className={css(styles.name, nameError !== null && styles.nameInvalid)}
        />
        {nameError === null ? null : (
          <span id="map-name-error" className={css(styles.nameError)}>
            <IconAlert size={16} />
            {nameError}
          </span>
        )}
        {entry !== null && intent === "revise" ? (
          <p className={css({ textStyle: "figure" }, styles.facts)}>
            Rev {entry.revision} · {entry.author}
          </p>
        ) : null}
        {entry !== null && intent === "fork" ? (
          <p className={css({ textStyle: "figure" }, styles.facts)}>
            <IconFork size={16} className={css(styles.factsIcon)} />
            <Link
              params={{ mapId: entry.mapId }}
              rel="noopener"
              target="_blank"
              title="Opens in a new tab"
              to="/maps/$mapId"
              className={css(styles.source)}
            >
              {entry.name}
            </Link>
            · {entry.author}
          </p>
        ) : null}
      </div>
      {entry !== null && intent === "revise" ? <MapRankMedal rank={entry.rank} size="sm" /> : null}
    </div>
  );
}

function EditorPhoneFallback({ map }: { map: MapCatalogEntry | null }) {
  const picture = map === null ? null : mapScreenshotSize("small", map.width, map.height);
  return (
    <div className={css(styles.phone)}>
      <div className={css(styles.phoneSheet)}>
        {map === null || picture === null ? null : (
          <div className={css(styles.phoneWell)} style={{ inlineSize: `${picture.width * 2}px` }}>
            <MapPicture
              alt=""
              maxScale={2}
              sourceHeight={picture.height}
              sourceWidth={picture.width}
              src={map.screenshot.small}
            />
          </div>
        )}
        <h1 className={css(styles.phoneTitle)}>Edit on a desktop</h1>
        {map === null ? (
          <RouterButton
            icon={<IconBack size={20} />}
            label="Maps"
            size="lg"
            to="/maps"
            variant="secondary"
          />
        ) : (
          <RouterButton
            icon={<IconBack size={20} />}
            label={map.name}
            params={{ mapId: map.mapId }}
            size="lg"
            to="/maps/$mapId"
            variant="secondary"
          />
        )}
      </div>
    </div>
  );
}

const styles = {
  page: css.raw({
    display: "grid",
    gridTemplateColumns: "minmax(0, 1fr) 384px",
    blockSize: "calc(100dvh - var(--notice-space))",
    minBlockSize: "640px",
  }),
  canvas: css.raw({
    display: "block",
    inlineSize: "100%",
    blockSize: "100%",
    imageRendering: "pixelated",
    outline: "none",
  }),
  rail: css.raw({
    display: "flex",
    flexDirection: "column",
    gap: { base: "3", _short: "2.5" },
    minBlockSize: "0",
    paddingBlock: "3.5",
    paddingInline: "3",
  }),
  spacer: css.raw({ flexGrow: "1", flexShrink: "1", flexBasis: "0" }),
  head: css.raw({
    display: "grid",
    gridTemplateColumns: "28px minmax(0, 1fr) auto",
    alignItems: "start",
    columnGap: "2",
    flexShrink: "0",
    paddingInline: "0.5",
  }),
  back: css.raw({
    display: "grid",
    placeItems: "center",
    inlineSize: "28px",
    blockSize: "36px",
    marginInlineStart: "[-6px]",
    color: "mark",
  }),
  headMain: css.raw({ display: "flex", flexDirection: "column", minInlineSize: "0" }),
  name: css.raw({
    boxSizing: "border-box",
    inlineSize: "100%",
    paddingBlock: "[2px 4px]",
    paddingInline: "0",
    borderStyle: "none",
    borderBlockEndColor: "rule.strong",
    borderBlockEndStyle: "solid",
    borderBlockEndWidth: "1px",
    backgroundColor: "transparent",
    color: "text",
    fontSize: "20",
    fontStretch: "125%",
    fontWeight: "900",
    lineHeight: "1.1",
    letterSpacing: "-0.025em",
    outline: { base: "none", _focusVisible: "2px solid {colors.mark}" },
    "&::placeholder": { color: "text.tertiary" },
  }),
  nameInvalid: css.raw({ borderBlockEndColor: "danger", borderBlockEndWidth: "2px" }),
  nameError: css.raw({
    display: "flex",
    alignItems: "center",
    gap: "1.5",
    marginBlockStart: "1.5",
    color: "danger",
    fontSize: "13.5",
    fontWeight: "650",
  }),
  facts: css.raw({
    display: "flex",
    alignItems: "center",
    gap: "1.5",
    margin: "0",
    marginBlockStart: "2",
    overflow: "hidden",
    color: "text.secondary",
  }),
  factsIcon: css.raw({ color: "text.tertiary" }),
  source: css.raw({ color: "mark", fontSize: "13.5", fontWeight: "650", textDecoration: "none" }),
  phone: css.raw({
    display: "flex",
    flexDirection: "column",
    paddingBlock: "5",
    paddingInline: "4",
  }),
  // The empty-state sheet, centered, with the title in the display face.
  phoneSheet: css.raw({
    display: "flex",
    flexDirection: "column",
    gap: "5",
    alignItems: "center",
    padding: "7",
    borderColor: "rule.strong",
    borderStyle: "dashed",
    borderWidth: "1px",
    backgroundColor: "sheet",
    textAlign: "center",
  }),
  phoneTitle: css.raw({ fontSize: "20" }),
  phoneWell: css.raw({
    display: "flex",
    flexDirection: "column",
    boxSizing: "content-box",
    maxInlineSize: "100%",
    padding: "4",
    backgroundColor: "ink.950",
  }),
};
