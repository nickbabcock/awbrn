import { Icon } from "@astryxdesign/core/Icon";
import { HStack, Stack, VStack } from "@astryxdesign/core/Stack";
import { Text } from "@astryxdesign/core/Text";
import { VisuallyHidden } from "@astryxdesign/core/VisuallyHidden";
import {
  borderVars,
  colorVars,
  radiusVars,
  shadowVars,
  spacingVars,
} from "@astryxdesign/core/theme/tokens.stylex";
import * as stylex from "@stylexjs/stylex";
import { type ReactNode, type SVGProps } from "react";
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
import { flankSize } from "#/matches/components/flank.stylex.ts";
import { awbrnVars } from "#/themes/awbrnTokens.stylex.ts";
import { ModalSheet } from "#/ui/ModalSheet.tsx";
import { pageLayout } from "#/ui/pageLayout.stylex.ts";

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
    <HStack
      align="center"
      aria-label={`${count} defense ${count === 1 ? "star" : "stars"}`}
      gap={0}
      role="img"
      xstyle={styles.stars}
    >
      {Array.from({ length: count }, (_, index) => (
        <Icon
          aria-hidden="true"
          icon={SpriteImage}
          key={index}
          style={TERRAIN_STAR ?? undefined}
          xstyle={styles.sprite}
        />
      ))}
    </HStack>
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
    <HStack align="center" as="span" gap={0}>
      <VisuallyHidden>Carrying {units.map((unit) => unit.name).join(", ")}</VisuallyHidden>
      {shown.map((cargo, index) => (
        <Icon
          aria-hidden="true"
          icon={SpriteImage}
          key={`${cargo.unit}-${index}`}
          style={unitSpriteStyle(cargo.unit, cargo.factionCode) ?? undefined}
          xstyle={styles.sprite}
        />
      ))}
      {remainder === 0 ? null : (
        <Text aria-hidden="true" hasTabularNumbers type="label" xstyle={styles.readout}>
          +{remainder}
        </Text>
      )}
    </HStack>
  );
}

function terrainLabel(tile: HoveredTile): string {
  return tile.terrainOwner === undefined
    ? tile.terrainName
    : `${tile.terrainOwner} ${tile.terrainName}`;
}

function SpriteImage(props: SVGProps<SVGSVGElement>) {
  return <svg {...props} />;
}

const styles = stylex.create({
  // A window the game opened on the battlefield: the standard outlined panel,
  // docked to a bottom corner of the board and never in the way of a pointer.
  window: {
    position: "absolute",
    insetBlockEnd: spacingVars["--spacing-2"],
    insetInlineStart: spacingVars["--spacing-2"],
    minInlineSize: "96px",
    // A long terrain name shortens rather than widening the window. The board
    // underneath is what the player is reading; a readout that grows to hold
    // "Missile Silo" would take three quarters of a phone's battlefield to do
    // it.
    maxInlineSize: `min(15rem, calc(100% - ${spacingVars["--spacing-4"]}))`,
    borderWidth: borderVars["--border-width"],
    borderStyle: "solid",
    borderColor: colorVars["--color-border-emphasized"],
    borderRadius: radiusVars["--radius-container"],
    backgroundColor: colorVars["--color-background-surface"],
    boxShadow: shadowVars["--shadow-med"],
    color: colorVars["--color-text-primary"],
    pointerEvents: "none",
    userSelect: "none",
    overflow: "hidden",
    zIndex: 1,
  },
  // The hop is instant. The readout is a window being redrawn where it is now
  // needed, not an object sliding across the board.
  windowEnd: {
    insetInlineStart: "auto",
    insetInlineEnd: spacingVars["--spacing-2"],
  },
  // With nothing to report the window shrinks to the one instruction a finger
  // is owed, and a mouse is shown nothing at all.
  hint: {
    minInlineSize: 0,
    paddingBlock: spacingVars["--spacing-1"],
    paddingInline: spacingVars["--spacing-2"],
  },
  absent: {
    display: "none",
  },
  hintText: {
    color: colorVars["--color-text-secondary"],
  },
  line: {
    paddingBlock: spacingVars["--spacing-1"],
    paddingInline: spacingVars["--spacing-2"],
  },
  // The second line of the same readout, so it divides with the soft rule
  // rather than with the panel outline.
  unitLine: {
    borderBlockStartWidth: borderVars["--border-width"],
    borderBlockStartStyle: "solid",
    borderBlockStartColor: awbrnVars.rule,
  },
  // The readings beside the art, in both blocks.
  details: {
    flex: "0 1 auto",
    minInlineSize: 0,
  },
  // Three readings in a column, set tight enough to read as one block of
  // stock rather than three separate facts.
  statLine: {
    minBlockSize: 0,
  },
  // The three icons are drawn the same width in the game's own atlas, so the
  // numbers beside them line up down the column with nothing to correct. The
  // box is never widened: each icon is a window onto the atlas, and a wider
  // window would show the sprite next to it.
  statIcon: {
    display: "block",
    flex: "0 0 auto",
  },
  readout: {
    lineHeight: 1.2,
    whiteSpace: "nowrap",
  },
  name: {
    flex: "0 1 auto",
    minInlineSize: 0,
    overflow: "hidden",
    textOverflow: "ellipsis",
    whiteSpace: "nowrap",
  },
  // Health that a single shot can end is the one number in the readout that
  // changes a decision, so it is the one number that changes color.
  critical: {
    color: colorVars["--color-text-red"],
  },
  low: {
    color: awbrnVars.warn,
  },
  // The three readings divide from the stock above them with the same soft
  // rule the blocks already use, and never with a second outline.
  reach: {
    alignItems: "stretch",
  },
  reachLabel: {
    flex: "0 0 auto",
    color: colorVars["--color-text-secondary"],
  },
  // The answer sits at the end of the line so the column of digits lines up
  // under itself, whatever the label beside it is called. Any mark on the
  // reading travels inside that group, ahead of the number, so it moves the
  // mark into the line rather than moving the digits out of the column.
  reachAnswer: {
    flex: "0 0 auto",
    marginInlineStart: "auto",
  },
  glyph: {
    display: "block",
    flex: "0 0 auto",
  },
  // Each mark wears its own field's color, so the legend and the board agree
  // on both counts: the same form and the same hue.
  glyphGlass: {
    color: colorVars["--color-icon-cyan"],
  },
  glyphBand: {
    color: colorVars["--color-icon-red"],
  },
  glyphSight: {
    color: colorVars["--color-icon-yellow"],
  },
  stars: {
    flex: "0 0 auto",
  },
  coordinates: {
    flex: "0 0 auto",
    color: colorVars["--color-text-secondary"],
  },
  sprite: {
    display: "block",
    flex: "0 0 auto",
  },
});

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
      <Text color="inherit" type="inherit" xstyle={docked.reachLabel}>
        {label}
      </Text>
      <Text color="inherit" type="inherit" xstyle={docked.reachValue}>
        {value}
      </Text>
    </>
  );
}

function ReachGrid({
  reach,
  xstyle,
}: {
  reach: InspectedUnitReadout;
  xstyle?: stylex.StyleXStyles;
}) {
  return (
    <Stack as="span" xstyle={[docked.reach, xstyle]}>
      {reachFigures(reach).map((figure) => (
        <Stack as="span" key={figure.label} xstyle={docked.reachCell}>
          <ReachFigure {...figure} />
        </Stack>
      ))}
    </Stack>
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
  headStyle,
  xstyle,
}: {
  reach: InspectedUnitReadout;
  tile: HoveredTile | null;
  headStyle?: stylex.StyleXStyles;
  xstyle?: stylex.StyleXStyles;
}) {
  const isUnderPointer = tile?.x === reach.position.x && tile.y === reach.position.y;
  return (
    <>
      {isUnderPointer ? null : (
        <ArtBlock
          art={<UnitArt factionCode={reach.factionCode} unit={reach.unit} />}
          name={reach.name}
          xstyle={headStyle}
        />
      )}
      <ReachGrid reach={reach} xstyle={xstyle} />
    </>
  );
}

// Raw spans: an inline atlas crop, which no Astryx component takes.
function TerrainArt({ tile }: { tile: HoveredTile }) {
  return (
    <span
      aria-label={terrainLabel(tile)}
      role="img"
      style={terrainTileStyle(tile.terrainSpriteIndex, 2)}
      {...stylex.props(docked.art)}
    />
  );
}

function UnitArt({ unit, factionCode }: { unit: HoveredUnit["unit"]; factionCode: string }) {
  return (
    <span
      aria-hidden="true"
      style={unitSpriteStyle(unit, factionCode, 2) ?? undefined}
      {...stylex.props(docked.art)}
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
    <HStack
      as="span"
      aria-label={`${label} ${value}${isLow ? ", low" : ""}`}
      role="img"
      xstyle={docked.figure}
    >
      <span aria-hidden="true" style={icon ?? undefined} {...stylex.props(docked.figureIcon)} />
      <Text
        color="inherit"
        type="inherit"
        aria-hidden="true"
        xstyle={[isCritical && docked.critical, isLow && docked.low]}
      >
        {value}
      </Text>
    </HStack>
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
  xstyle,
}: {
  art: ReactNode;
  children?: ReactNode;
  name: string;
  xstyle: stylex.StyleXStyles;
}) {
  return (
    <HStack as="span" xstyle={xstyle}>
      {art}
      <Stack as="span" xstyle={docked.stack}>
        <Text color="inherit" type="inherit" xstyle={docked.name}>
          {name}
        </Text>
        {children}
      </Stack>
    </HStack>
  );
}

function Coordinates({ tile }: { tile: HoveredTile }) {
  return (
    <Text color="inherit" type="inherit" xstyle={docked.coordinate}>
      {tile.x + 1},{tile.y + 1}
    </Text>
  );
}

/**
 * What the board does not show of the tile under the cursor: its shelter, what
 * is left of a capture, and the unit's cargo, ammo and fuel. Its room is held
 * while the cursor is on nothing, so what stands around it stays put.
 */
export function TileWindow({ lab = null }: { lab?: LabReadout | null }) {
  const tile = useGameStore((state) => state.hoveredTile);
  const unit = tile?.unit;
  const stock = unit === undefined ? null : stockWords(unit);
  return (
    <section aria-label="Tile under the cursor" {...stylex.props(docked.window)}>
      {tile === null ? null : (
        <>
          <HStack align="center" as="span" gap={2}>
            <b {...stylex.props(docked.windowName)}>{tile.terrainName}</b>
            <DefenseStars count={tile.defenseStars} />
          </HStack>
          {tile.captureRemaining === undefined ? null : (
            <span>{tile.captureRemaining} to capture</span>
          )}
          {stock === null || unit === undefined ? null : (
            <>
              <HStack align="center" as="span" gap={2} xstyle={docked.windowUnit}>
                <b {...stylex.props(docked.windowName)}>{unit.name}</b>
                <Cargo units={unit.loadedUnits} />
              </HStack>
              <span>{stock}</span>
            </>
          )}
          {lab !== null && tile.terrainName === "Lab" ? <LabLine lab={lab} /> : null}
        </>
      )}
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
      {...stylex.props(docked.line, docked.lands)}
    >
      <HStack align="center" as="span" xstyle={docked.lineGroup}>
        <Text color="inherit" type="inherit" xstyle={docked.name}>
          {tile.terrainName}
        </Text>
        <DefenseStars count={tile.defenseStars} />
        {tile.captureRemaining === undefined ? null : (
          <span>{tile.captureRemaining} to capture</span>
        )}
      </HStack>
      {tile.unit === undefined ? null : (
        <HStack align="center" as="span" xstyle={[docked.lineGroup, docked.lineUnit]}>
          <Text color="inherit" type="inherit" xstyle={docked.name}>
            {tile.unit.name}
          </Text>
          <Cargo units={tile.unit.loadedUnits} />
          {low === null ? null : <span>{low}</span>}
        </HStack>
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
    <VStack gap={0}>
      {tile === null ? null : (
        <ArtBlock
          art={<TerrainArt tile={tile} />}
          name={
            tile.terrainOwner === undefined
              ? tile.terrainName
              : `${tile.terrainName} · ${tile.terrainOwner}`
          }
          xstyle={docked.sheetLine}
        >
          <HStack as="span" xstyle={docked.figures}>
            {terrainFigures(tile).map((figure) => (
              <Figure key={figure.label} {...figure} />
            ))}
            <Coordinates tile={tile} />
          </HStack>
        </ArtBlock>
      )}
      {tile?.unit === undefined ? null : (
        <ArtBlock
          art={<UnitArt factionCode={tile.unit.factionCode} unit={tile.unit.unit} />}
          name={tile.unit.name}
          xstyle={docked.sheetLine}
        >
          <HStack as="span" xstyle={docked.figures}>
            {unitFigures(tile.unit).map((figure) => (
              <Figure key={figure.label} {...figure} />
            ))}
          </HStack>
          {tile.unit.loadedUnits.length === 0 ? null : (
            <HStack as="span" xstyle={docked.figures}>
              <Cargo units={tile.unit.loadedUnits} />
            </HStack>
          )}
        </ArtBlock>
      )}
      {reach === null ? null : (
        <ReachBlock
          headStyle={docked.sheetLine}
          reach={reach}
          tile={tile}
          xstyle={docked.sheetReach}
        />
      )}
    </VStack>
  );
}

/** Two visible frames: halfway, then there. */
const land = stylex.keyframes({
  from: { opacity: 0 },
  to: { opacity: 1 },
});

const docked = stylex.create({
  lands: {
    animationName: {
      default: land,
      [pageLayout.reducedMotionMedia]: "none",
    },
    animationDuration: "90ms",
    animationTimingFunction: awbrnVars.easeStep,
  },
  window: {
    display: { default: "flex", [flankSize.side]: "none" },
    flexDirection: "column",
    flexShrink: 0,
    minBlockSize: { default: "53px", [flankSize.wide]: "61px" },
    fontSize: { default: "13px", [flankSize.wide]: "15px" },
    fontWeight: 550,
    lineHeight: 1.35,
    userSelect: "none",
  },
  // Cargo stands a little over a line of the window, which keeps its height.
  windowUnit: {
    marginBlock: "-1px",
  },
  windowName: {
    fontWeight: 800,
  },
  art: {
    display: "block",
    flexShrink: 0,
  },
  stack: {
    display: "grid",
    gap: spacingVars["--spacing-1"],
    minInlineSize: 0,
  },
  name: {
    minInlineSize: 0,
    overflow: "hidden",
    textOverflow: "ellipsis",
    whiteSpace: "nowrap",
    fontSize: awbrnVars.text14,
    fontWeight: 750,
    lineHeight: 1.15,
  },
  figures: {
    flexWrap: "wrap",
    alignItems: "center",
    gap: `${spacingVars["--spacing-1"]} ${awbrnVars.spacing2_5}`,
  },
  figure: {
    display: "inline-flex",
    alignItems: "center",
    gap: spacingVars["--spacing-1"],
    fontFamily: awbrnVars.fontFigure,
    fontSize: awbrnVars.text12_5,
    fontStretch: "87.5%",
    fontVariantNumeric: "tabular-nums",
    fontWeight: 600,
    lineHeight: 1,
    whiteSpace: "nowrap",
  },
  figureIcon: {
    display: "block",
    flexShrink: 0,
  },
  critical: {
    color: awbrnVars.danger,
  },
  low: {
    color: awbrnVars.warn,
  },
  coordinate: {
    fontFamily: awbrnVars.fontFigure,
    fontSize: awbrnVars.text11_5,
    fontStretch: "87.5%",
    fontWeight: 500,
    lineHeight: 1,
  },
  reach: {
    display: "grid",
    gridAutoFlow: "column",
    gridAutoColumns: "minmax(0, 1fr)",
    borderBlockStartColor: awbrnVars.rule,
    borderBlockStartStyle: "solid",
    borderBlockStartWidth: borderVars["--border-width"],
  },
  reachCell: {
    display: "grid",
    gap: spacingVars["--spacing-1"],
    paddingBlock: spacingVars["--spacing-2"],
    paddingInline: awbrnVars.spacing2_5,
    borderInlineStartColor: awbrnVars.rule,
    borderInlineStartStyle: "solid",
    borderInlineStartWidth: {
      default: borderVars["--border-width"],
      ":first-child": 0,
    },
  },
  reachLabel: {
    fontSize: awbrnVars.textMicro,
    fontWeight: 650,
    fontStretch: "85%",
    letterSpacing: "0.06em",
    lineHeight: 1,
    textTransform: "uppercase",
  },
  reachValue: {
    fontFamily: awbrnVars.fontFigure,
    fontSize: awbrnVars.text15,
    fontStretch: "87.5%",
    fontVariantNumeric: "tabular-nums",
    fontWeight: 600,
    lineHeight: 1,
  },
  line: {
    pointerEvents: "auto",
    display: "flex",
    alignItems: "center",
    gap: spacingVars["--spacing-3"],
    minInlineSize: 0,
    blockSize: "44px",
    paddingInlineStart: spacingVars["--spacing-1"],
    paddingInlineEnd: spacingVars["--spacing-3"],
    overflow: "hidden",
    borderColor: awbrnVars.mark,
    borderStyle: "solid",
    borderWidth: "2px",
    backgroundColor: awbrnVars.ink900,
    color: awbrnVars.textOnInkStrong,
    whiteSpace: "nowrap",
    fontFamily: "inherit",
    textAlign: "start",
    cursor: "pointer",
  },
  lineGroup: {
    display: "inline-flex",
    alignItems: "center",
    gap: spacingVars["--spacing-2"],
    minInlineSize: 0,
  },
  lineUnit: {
    paddingInlineStart: spacingVars["--spacing-3"],
    borderInlineStartColor: awbrnVars.rule,
    borderInlineStartStyle: "solid",
    borderInlineStartWidth: borderVars["--border-width"],
  },
  sheetLine: {
    alignItems: "center",
    gap: spacingVars["--spacing-3"],
    minBlockSize: "64px",
    paddingBlock: awbrnVars.spacing2_5,
    paddingInline: spacingVars["--spacing-4"],
    borderBlockEndColor: awbrnVars.rule,
    borderBlockEndStyle: "solid",
    borderBlockEndWidth: borderVars["--border-width"],
  },
  sheetReach: {
    borderBlockStartWidth: 0,
  },
});
