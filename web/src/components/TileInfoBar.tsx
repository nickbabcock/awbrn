import { useLayoutEffect, useRef, type ReactNode } from "react";
import { clearCorner, type LabelBox } from "#/matches/components/target_labels.ts";
import { TILE_PX } from "#/matches/components/tile_anchor.ts";
import { LabLine, type LabReadout } from "#/matches/components/UnitRules.tsx";
import type {
  HoveredCargoUnit,
  HoveredTile,
  HoveredUnit,
  InspectedUnitReadout,
} from "#/wasm/awbrn_wasm.js";
import {
  terrainTileStyle,
  uiAtlasSpriteStyle,
  unitSpriteStyle,
} from "#/components/game_sprites.ts";
import { useGameStore } from "#/engine/store.ts";
import { ModalSheet } from "#/ui/ModalSheet.tsx";
import { css } from "#styled/css";
import { HStack, Stack, VisuallyHidden } from "#styled/jsx";
import type { SystemStyleObject } from "#styled/types";

const TERRAIN_STAR = uiAtlasSpriteStyle("TerrainStar.png");
const HP = uiAtlasSpriteStyle("HP.png");
const AMMO = uiAtlasSpriteStyle("Ammo.png");
const FUEL = uiAtlasSpriteStyle("Fuel.png");
// The income icon: a building earning. A capture is a building changing hands,
// which is the same event one turn earlier.
const CAPTURE = uiAtlasSpriteStyle("BuildingsCaptured.png");

/** What a property costs to take, per `spec/`. */
const CAPTURE_POINTS = 20;

/** Cargo shown as sprites before the rest is counted rather than drawn. */
const CARGO_SPRITE_LIMIT = 4;

/** The terrain's shelter, counted in the game's own stars. */
function DefenseStars({ count }: { count: number }) {
  return (
    <div
      aria-label={`${count} defense ${count === 1 ? "star" : "stars"}`}
      role="img"
      className={css(styles.stars)}
    >
      {Array.from({ length: count }, (_, index) => (
        <span
          aria-hidden="true"
          key={index}
          style={TERRAIN_STAR ?? undefined}
          className={css(styles.sprite)}
        />
      ))}
    </div>
  );
}

/**
 * What a transport is carrying, drawn rather than listed.
 *
 * Cargo is at most eight units and usually one or two, so the sprites say it
 * faster than names would and in a fraction of the width. Past what fits, the
 * remainder is counted.
 */
function Cargo({ units }: { units: HoveredCargoUnit[] }) {
  if (units.length === 0) {
    return null;
  }

  const shown = units.slice(0, CARGO_SPRITE_LIMIT);
  const remainder = units.length - shown.length;

  return (
    <HStack align="center" gap="0" as="span">
      <VisuallyHidden>Carrying {units.map((unit) => unit.name).join(", ")}</VisuallyHidden>
      {shown.map((cargo, index) => (
        <span
          aria-hidden="true"
          key={`${cargo.unit}-${index}`}
          style={unitSpriteStyle(cargo.unit, cargo.factionCode) ?? undefined}
          className={css(styles.sprite)}
        />
      ))}
      {remainder === 0 ? null : (
        <span
          aria-hidden="true"
          className={css(styles.readout, { fontVariantNumeric: "tabular-nums" })}
        >
          +{remainder}
        </span>
      )}
    </HStack>
  );
}

function terrainLabel(tile: HoveredTile): string {
  return tile.terrainOwner === undefined
    ? tile.terrainName
    : `${tile.terrainOwner} ${tile.terrainName}`;
}

const styles = {
  readout: css.raw({ textStyle: "label", color: "text", lineHeight: "1.2", whiteSpace: "nowrap" }),
  stars: css.raw({ display: "flex", alignItems: "center", gap: "0", flex: "0 0 auto" }),
  sprite: css.raw({ display: "block", flex: "0 0 auto" }),
};

/* Docked readouts: the tile window beside the board, the one-line tile row,
   and the tile sheet a phone opens from it. */

/** A unit that has moved this turn has no movement left to read. */
function moveFigure(reach: InspectedUnitReadout): string {
  return reach.moved ? "–" : `${reach.movement}`;
}

/** The reach of the unit being read, as three short figures. */
function reachFigures(reach: InspectedUnitReadout) {
  const range =
    reach.rangeMinimum === undefined || reach.rangeMaximum === undefined
      ? "—"
      : reach.rangeMinimum === reach.rangeMaximum
        ? `${reach.rangeMaximum}`
        : `${reach.rangeMinimum}–${reach.rangeMaximum}`;
  return [
    { label: "Move", value: moveFigure(reach) },
    { label: "Range", value: range },
    ...(reach.sight === undefined ? [] : [{ label: "Sight", value: `${reach.sight.tiles}` }]),
  ];
}

function ReachFigure({ label, value }: { label: string; value: string }) {
  return (
    <>
      <span className={css(docked.reachLabel)}>{label}</span>
      <span className={css(docked.reachValue)}>{value}</span>
    </>
  );
}

/**
 * The reach of the unit being read, under the tile's own figures. Off that
 * unit's tile it is headed by the unit: unnamed, its figures would read as
 * those of the tile, or the unit, just above them.
 */
export function ReachBlock({
  reach,
  tile,
}: {
  reach: InspectedUnitReadout;
  tile: HoveredTile | null;
}) {
  const isUnderPointer = tile?.x === reach.position.x && tile.y === reach.position.y;
  return (
    <>
      {isUnderPointer ? null : (
        <ArtBlock
          art={<UnitArt factionCode={reach.factionCode} unit={reach.unit} />}
          name={reach.name}
          css={docked.sheetLine}
        />
      )}
      <span className={css(docked.reach)}>
        {reachFigures(reach).map((figure) => (
          <span key={figure.label} className={css(docked.reachCell)}>
            <ReachFigure {...figure} />
          </span>
        ))}
      </span>
    </>
  );
}

function TerrainArt({ tile, rise }: { tile: HoveredTile; rise?: number }) {
  return (
    <span
      aria-label={terrainLabel(tile)}
      role="img"
      style={terrainTileStyle(tile.terrainSpriteIndex, 2, rise)}
      className={css(docked.art)}
    />
  );
}

function UnitArt({ unit, factionCode }: { unit: HoveredUnit["unit"]; factionCode: string }) {
  return (
    <span
      aria-hidden="true"
      style={unitSpriteStyle(unit, factionCode, 2) ?? undefined}
      className={css(docked.art)}
    />
  );
}

function Figure({
  icon,
  label,
  value,
  isCritical = false,
  isLow = false,
}: {
  icon: ReturnType<typeof uiAtlasSpriteStyle>;
  label: string;
  value: string;
  isCritical?: boolean;
  /** At or under the quarter mark the board's status corner warns at. */
  isLow?: boolean;
}) {
  return (
    <span
      aria-label={`${label} ${value}${isLow ? ", low" : ""}`}
      role="img"
      className={css(docked.figure)}
    >
      <span aria-hidden="true" style={icon ?? undefined} className={css(docked.figureIcon)} />
      <span aria-hidden="true" className={css(isCritical && docked.critical, isLow && docked.low)}>
        {value}
      </span>
    </span>
  );
}

function terrainFigures(tile: HoveredTile) {
  return [
    { icon: TERRAIN_STAR, label: "Defense", value: `${tile.defenseStars}` },
    ...(tile.captureRemaining === undefined
      ? []
      : [
          {
            icon: CAPTURE,
            label: "Capture left",
            value: `${tile.captureRemaining} / ${CAPTURE_POINTS}`,
          },
        ]),
  ];
}

/** What a unit has left, each beside its ceiling. */
function unitFigures(unit: HoveredUnit) {
  const amount = (value: number | undefined, maximum: number) => `${value ?? "—"} / ${maximum}`;
  return [
    {
      icon: HP,
      label: "HP",
      value: unit.health === undefined ? "—" : amount(unit.health, 10),
      isCritical: unit.health !== undefined && unit.health <= 3,
    },
    ...(unit.ammoDisplay === "none" || unit.ammoDisplay === "unlimited"
      ? []
      : [
          {
            icon: AMMO,
            label: "Ammo",
            value: amount(unit.ammo, unit.maxAmmo),
            isLow: unit.lowAmmo,
          },
        ]),
    { icon: FUEL, label: "Fuel", value: amount(unit.fuel, unit.maxFuel), isLow: unit.lowFuel },
  ];
}

/** Art beside a name and the lines of figures under it. */
function ArtBlock({
  art,
  children,
  name,
  css: cssProp,
}: {
  art: ReactNode;
  children?: ReactNode;
  name: string;
  css: SystemStyleObject;
}) {
  return (
    <span className={css({ display: "flex" }, cssProp)}>
      {art}
      <span className={css(docked.stack)}>
        <span className={css(docked.name)}>{name}</span>
        {children}
      </span>
    </span>
  );
}

function Coordinates({ tile }: { tile: HoveredTile }) {
  return (
    <span className={css(docked.coordinate)}>
      {tile.x + 1},{tile.y + 1}
    </span>
  );
}

const CORNERS = [
  "2px auto auto 2px",
  "2px 2px auto auto",
  "auto auto 2px 2px",
  "auto 2px 2px auto",
];

/**
 * Keeps the readout in a corner of the table, off the tile it reads and the tiles beside it, the
 * selected unit, its targets, the forecasts and an open menu. Its home is the top left, where a
 * whole map leaves a row for its tallest tiles.
 */
function useClearCorner() {
  const ref = useRef<HTMLElement>(null);
  const tile = useGameStore((state) => state.hoveredTile);
  const selected = useGameStore((state) => state.inspectedUnit?.position);
  const preview = useGameStore((state) => state.attackPreview);
  const orders = useGameStore((state) => state.unitActions);
  const production = useGameStore((state) => state.productionOptions);
  useLayoutEffect(() => {
    const place = () => {
      const panel = ref.current;
      const table = panel?.offsetParent;
      const canvas = table?.querySelector("[data-board-canvas]")?.getBoundingClientRect();
      const view = useGameStore.getState().boardView;
      if (!panel || !table || !canvas || !view || !tile) return;
      const surface = table.getBoundingClientRect();
      const size = TILE_PX * view.scale;
      /** A tile's box, with `by` tiles around it. */
      const box = ({ x, y }: { x: number; y: number }, by = 0): LabelBox => ({
        left: canvas.left - surface.left + (x - by - view.view.x) * size,
        top: canvas.top - surface.top + (y - by - view.view.y) * size,
        width: (1 + 2 * by) * size,
        height: (1 + 2 * by) * size,
      });
      const tiles = [
        selected,
        orders?.destination,
        ...(preview?.targets ?? []).map(({ target }) => target),
      ].filter((at) => at !== undefined);
      const drawn = [...table.querySelectorAll("[role=dialog], [data-forecasts] > *")].map(
        (element) => {
          const { height, left, top, width } = element.getBoundingClientRect();
          return { left: left - surface.left, top: top - surface.top, width, height };
        },
      );
      const corner = clearCorner(
        { width: panel.offsetWidth, height: panel.offsetHeight },
        surface,
        [box(tile, 1), ...tiles.map((at) => box(at)), ...drawn],
      );
      panel.style.inset = CORNERS[corner]!;
    };
    place();
    return useGameStore.subscribe((state, previous) => {
      if (state.boardView !== previous.boardView) place();
    });
  }, [orders, preview, production, selected, tile]);
  return ref;
}

/**
 * What the board does not show of the tile under the cursor: its shelter, what
 * is left of a capture, and the unit's cargo, ammo and fuel. It takes no press from the board.
 */
export function TileWindow({ lab = null }: { lab?: LabReadout | null }) {
  const tile = useGameStore((state) => state.hoveredTile);
  const ref = useClearCorner();
  if (tile === null) return null;
  const unit = tile.unit;
  const stock = unit === undefined ? null : stockWords(unit);
  return (
    <section ref={ref} aria-label="Tile under the cursor" className={css(docked.window)}>
      <span className={css(docked.windowCell)}>
        {/* Half a tile of what stands on it: a whole city, the foot of a tower. */}
        <TerrainArt rise={8} tile={tile} />
        <span>
          <b className={css(docked.windowName)}>{tile.terrainName}</b>
          {tile.defenseStars === 0 && tile.captureRemaining === undefined ? null : (
            <span className={css(docked.windowLine)}>
              <DefenseStars count={tile.defenseStars} />
              {tile.captureRemaining === undefined ? null : (
                <span>{tile.captureRemaining} to capture</span>
              )}
            </span>
          )}
        </span>
      </span>
      {unit === undefined ? null : (
        <span className={css(docked.windowCell, docked.windowUnit)}>
          <UnitArt factionCode={unit.factionCode} unit={unit.unit} />
          <span>
            <span className={css(docked.windowLine)}>
              <b className={css(docked.windowName)}>{unit.name}</b>
              <Cargo units={unit.loadedUnits} />
            </span>
            {stock}
          </span>
        </span>
      )}
      {lab !== null && tile.terrainName === "Lab" ? <LabLine lab={lab} /> : null}
    </section>
  );
}

/**
 * `Ammo 6, fuel 70`: what runs out, or only what is running low. Null where
 * there is nothing to say, or the viewer may not know.
 */
function stockWords(unit: HoveredUnit, isLowOnly = false): string | null {
  if (unit.fuel === undefined) return null;
  const words = [
    unit.ammoDisplay === "none" || unit.ammoDisplay === "unlimited" || (isLowOnly && !unit.lowAmmo)
      ? null
      : `ammo ${unit.ammo}`,
    isLowOnly && !unit.lowFuel ? null : `fuel ${unit.fuel}`,
  ]
    .filter((word) => word !== null)
    .join(", ");
  return words === "" ? null : words.charAt(0).toUpperCase() + words.slice(1);
}

/**
 * A phone's tile in one line over the board: what the board does not show of
 * it. The whole line is the key to the tile sheet.
 */
export function TileLine({ onOpen }: { onOpen: () => void }) {
  const tile = useGameStore((state) => state.hoveredTile);
  if (tile === null) return null;
  const low = tile.unit === undefined ? null : stockWords(tile.unit, true);

  return (
    <button
      aria-haspopup="dialog"
      aria-label={tileLineLabel(tile)}
      onClick={onOpen}
      type="button"
      className={css(docked.line, docked.lands)}
    >
      <span className={css({ display: "flex", alignItems: "center" }, docked.lineGroup)}>
        <span className={css(docked.name)}>{tile.terrainName}</span>
        <DefenseStars count={tile.defenseStars} />
        {tile.captureRemaining === undefined ? null : (
          <span>{tile.captureRemaining} to capture</span>
        )}
      </span>
      {tile.unit === undefined ? null : (
        <span
          className={css(
            { display: "flex", alignItems: "center" },
            docked.lineGroup,
            docked.lineUnit,
          )}
        >
          <span className={css(docked.name)}>{tile.unit.name}</span>
          <Cargo units={tile.unit.loadedUnits} />
          {low === null ? null : <span>{low}</span>}
        </span>
      )}
    </button>
  );
}

function tileLineLabel(tile: HoveredTile): string {
  return tile.unit === undefined
    ? `${tile.terrainName}: tile details`
    : `${tile.unit.name} on ${tile.terrainName}: tile details`;
}

/**
 * The tile sheet, named for what stands on the tile: the unit, or else the
 * terrain. It reads the name itself, so the page that holds it is not drawn
 * again each time the tile under a finger or the mouse changes.
 */
export function TileSheet({
  isOpen,
  onOpenChange,
}: {
  isOpen: boolean;
  onOpenChange: (isOpen: boolean) => void;
}) {
  const title = useGameStore(
    (state) => state.hoveredTile?.unit?.name ?? state.hoveredTile?.terrainName ?? "Tile",
  );
  return (
    <ModalSheet isOpen={isOpen} onOpenChange={onOpenChange} title={title}>
      <TileDetails />
    </ModalSheet>
  );
}

/** The tile sheet's body: names, every stat, and the reach. */
export function TileDetails() {
  const tile = useGameStore((state) => state.hoveredTile);
  const reach = useGameStore((state) => state.inspectedUnit);

  return (
    <Stack gap="0">
      {tile === null ? null : (
        <ArtBlock
          art={<TerrainArt tile={tile} />}
          name={
            tile.terrainOwner === undefined
              ? tile.terrainName
              : `${tile.terrainName} · ${tile.terrainOwner}`
          }
          css={docked.sheetLine}
        >
          <span className={css({ display: "flex" }, docked.figures)}>
            {terrainFigures(tile).map((figure) => (
              <Figure key={figure.label} {...figure} />
            ))}
            <Coordinates tile={tile} />
          </span>
        </ArtBlock>
      )}
      {tile?.unit === undefined ? null : (
        <ArtBlock
          art={<UnitArt factionCode={tile.unit.factionCode} unit={tile.unit.unit} />}
          name={tile.unit.name}
          css={docked.sheetLine}
        >
          <span className={css({ display: "flex" }, docked.figures)}>
            {unitFigures(tile.unit).map((figure) => (
              <Figure key={figure.label} {...figure} />
            ))}
          </span>
          {tile.unit.loadedUnits.length === 0 ? null : (
            <span className={css({ display: "flex" }, docked.figures)}>
              <Cargo units={tile.unit.loadedUnits} />
            </span>
          )}
        </ArtBlock>
      )}
      {reach === null ? null : <ReachBlock reach={reach} tile={tile} />}
    </Stack>
  );
}

/** Two visible frames: halfway, then there. */

const docked = {
  lands: css.raw({
    animationName: { base: "appear", _reducedMotion: "none" },
    animationDuration: "90ms",
    animationTimingFunction: "step",
  }),
  // No taller than the row most maps leave over them, so there it covers none of the board.
  window: css.raw({
    position: "absolute",
    zIndex: "1",
    display: "flex",
    alignItems: "stretch",
    borderColor: "mark",
    borderStyle: "solid",
    borderWidth: "2px",
    backgroundColor: "ink.900",
    color: "text",
    fontSize: "14",
    fontWeight: "550",
    lineHeight: "18px",
    whiteSpace: "nowrap",
    pointerEvents: "none",
    userSelect: "none",
  }),
  windowCell: css.raw({
    display: "flex",
    alignItems: "center",
    gap: "2",
    minBlockSize: "48px",
    paddingInlineEnd: "2.5",
  }),
  windowLine: css.raw({ display: "flex", alignItems: "center", gap: "2", blockSize: "18px" }),
  windowUnit: css.raw({
    borderInlineStartColor: "rule",
    borderInlineStartStyle: "solid",
    borderInlineStartWidth: "1px",
  }),
  windowName: css.raw({ fontWeight: "800" }),
  art: css.raw({ display: "block", flexShrink: "0" }),
  stack: css.raw({ display: "grid", gap: "1", minInlineSize: "0" }),
  name: css.raw({
    minInlineSize: "0",
    overflow: "hidden",
    textOverflow: "ellipsis",
    whiteSpace: "nowrap",
    fontSize: "14",
    fontWeight: "750",
    lineHeight: "1.15",
  }),
  figures: css.raw({ flexWrap: "wrap", alignItems: "center", gap: "[{spacing.1} {spacing.2.5}]" }),
  figure: css.raw({
    display: "inline-flex",
    alignItems: "center",
    gap: "1",
    fontSize: "12.5",
    fontStretch: "87.5%",
    fontVariantNumeric: "tabular-nums",
    fontWeight: "600",
    lineHeight: "1",
    whiteSpace: "nowrap",
  }),
  figureIcon: css.raw({ display: "block", flexShrink: "0" }),
  critical: css.raw({ color: "danger" }),
  low: css.raw({ color: "warn" }),
  coordinate: css.raw({
    fontSize: "11.5",
    fontStretch: "87.5%",
    fontWeight: "500",
    lineHeight: "1",
  }),
  reach: css.raw({
    flexDirection: "column",
    display: "grid",
    gridAutoFlow: "column",
    gridAutoColumns: "minmax(0, 1fr)",
  }),
  reachCell: css.raw({
    flexDirection: "column",
    display: "grid",
    gap: "1",
    paddingBlock: "2",
    paddingInline: "2.5",
    borderInlineStartColor: "rule",
    borderInlineStartStyle: "solid",
    borderInlineStartWidth: { base: "1px", _firstChild: "0" },
  }),
  reachLabel: css.raw({
    fontSize: "11",
    fontWeight: "650",
    fontStretch: "85%",
    letterSpacing: "0.06em",
    lineHeight: "1",
    textTransform: "uppercase",
  }),
  reachValue: css.raw({
    fontSize: "15",
    fontStretch: "87.5%",
    fontVariantNumeric: "tabular-nums",
    fontWeight: "600",
    lineHeight: "1",
  }),
  line: css.raw({
    pointerEvents: "auto",
    display: "flex",
    alignItems: "center",
    gap: "3",
    minInlineSize: "0",
    blockSize: "44px",
    paddingInlineStart: "1",
    paddingInlineEnd: "3",
    overflow: "hidden",
    borderColor: "mark",
    borderStyle: "solid",
    borderWidth: "2px",
    backgroundColor: "ink.900",
    color: "text",
    whiteSpace: "nowrap",
    textAlign: "start",
    cursor: "pointer",
  }),
  lineGroup: css.raw({
    display: "inline-flex",
    alignItems: "center",
    gap: "2",
    minInlineSize: "0",
  }),
  lineUnit: css.raw({
    paddingInlineStart: "3",
    borderInlineStartColor: "rule",
    borderInlineStartStyle: "solid",
    borderInlineStartWidth: "1px",
  }),
  sheetLine: css.raw({
    alignItems: "center",
    gap: "3",
    minBlockSize: "64px",
    paddingBlock: "2.5",
    paddingInline: "4",
    borderBlockEndColor: "rule",
    borderBlockEndStyle: "solid",
    borderBlockEndWidth: "1px",
  }),
};
