import { HStack, Stack, VStack } from "@astryxdesign/core/Stack";
import * as stylex from "@stylexjs/stylex";
import { useLayoutEffect, useRef } from "react";
import { UnitSprite } from "#/matches/components/AttackEngagement.tsx";
import { formatStars, PowerStars, powerName } from "#/matches/components/Armies.tsx";
import {
  dealFigure,
  engagementLabel,
  healthBoxes,
  outcomeWords,
  replyWords,
  takeFigure,
} from "#/matches/components/attack_forecast.ts";
import { flankSize } from "#/matches/components/flank.stylex.ts";
import { placeLabels } from "#/matches/components/target_labels.ts";
import { TILE_PX } from "#/matches/components/tile_anchor.ts";
import { useCoverReport } from "#/matches/components/useBoardCover.ts";
import { useGameStore } from "#/engine/store.ts";
import { powerReach, type PowerReach } from "#/replay/power_meter.ts";
import { awbrnVars } from "#/themes/awbrnTokens.stylex.ts";
import { pageLayout } from "#/ui/pageLayout.stylex.ts";
import type {
  AttackAim,
  AttackForecast,
  AttackPreviewChanged,
  PlayerRosterEntry,
  Tile,
} from "#/wasm/awbrn_wasm.js";

/** What a list of the targets in reach needs besides the forecasts. */
interface TargetsProps {
  /** The army that fires, whose power the attack may fill. */
  entry: PlayerRosterEntry | null;
  onAim: (target: Tile) => void;
  ownerOf?: (factionCode: string) => string | null;
  preview: AttackPreviewChanged;
}

/**
 * The targets in reach, on the army's side by the board: what each would be
 * dealt and what would come back. A press takes aim, as a press on the target
 * does.
 */
export function InReach({ entry, onAim, ownerOf, preview }: TargetsProps) {
  return (
    <VStack gap={1} xstyle={styles.block}>
      <h2 {...stylex.props(styles.title)}>In reach</h2>
      <ul {...stylex.props(styles.rows)}>
        {preview.targets.map((aim, index) => (
          <li key={`${aim.target.x},${aim.target.y}`}>
            <TargetKey
              aim={aim}
              entry={entry}
              isAimed={index === preview.aimed}
              isNamed
              onAim={onAim}
              ownerOf={ownerOf}
            />
          </li>
        ))}
      </ul>
    </VStack>
  );
}

/**
 * The targets in reach on a phone, over the board's foot above the dock's
 * keys: a card each, and under the one aimed at what becomes of it. The board
 * keeps its size, and is told how much of its foot they cover.
 */
export function PhoneTargets({
  onCover,
  ...targets
}: TargetsProps & { onCover: ((top: number | null) => void) | undefined }) {
  const { entry, onAim, ownerOf, preview } = targets;
  const ref = useRef<HTMLElement>(null);
  useCoverReport(ref, onCover);
  const aimed = preview.aimed === undefined ? null : (preview.targets[preview.aimed] ?? null);
  const rowRef = useRef<HTMLUListElement>(null);
  useLayoutEffect(() => {
    // The row alone scrolls: `scrollIntoView` would scroll the page too.
    const row = rowRef.current;
    const card = row?.children[preview.aimed ?? -1] as HTMLElement | undefined;
    if (!row || !card) return;
    const inset = card.offsetLeft - row.offsetLeft;
    if (inset < row.scrollLeft || inset + card.offsetWidth > row.scrollLeft + row.clientWidth) {
      row.scrollLeft = inset;
    }
  }, [preview.aimed]);
  const reach = aimed && entry ? reachOf(entry, aimed) : null;
  return (
    <VStack aria-label="In reach" gap={0} ref={ref} role="group" xstyle={styles.rise}>
      <ul ref={rowRef} {...stylex.props(styles.cards)}>
        {preview.targets.map((aim, index) => (
          <li
            key={`${aim.target.x},${aim.target.y}`}
            {...stylex.props(styles.cardItem, preview.targets.length > 3 && styles.cardItemMany)}
          >
            <TargetKey
              aim={aim}
              entry={entry}
              isAimed={index === preview.aimed}
              isCard
              onAim={onAim}
              ownerOf={ownerOf}
            />
          </li>
        ))}
      </ul>
      {aimed === null ? null : (
        <VStack gap={0} xstyle={styles.strip}>
          <HStack align="center" xstyle={styles.stripRow}>
            <HealthBoxes forecast={aimed.forecast} xstyle={styles.stripBoxes} />
            <b {...stylex.props(styles.stripWords)}>
              {outcomeWords(aimed.forecast)}
              <Reply forecast={aimed.forecast} preview={preview} />
            </b>
          </HStack>
          {entry && reach ? (
            <HStack align="center" xstyle={styles.stripRow}>
              <PowerStars entry={entry} gain={aimed.charge?.attacker} size={20} />
              <b {...stylex.props(styles.stripWords)}>{powerWords(entry, reach)}</b>
            </HStack>
          ) : null}
        </VStack>
      )}
    </VStack>
  );
}

/** One target: its art, what it is dealt and what it deals back. */
function TargetKey({
  aim,
  entry,
  isAimed,
  isCard = false,
  isNamed = false,
  onAim,
  ownerOf,
}: {
  aim: AttackAim;
  entry: PlayerRosterEntry | null;
  isAimed: boolean;
  isCard?: boolean;
  /** Beside its art, where there is room for its name. */
  isNamed?: boolean;
  onAim: (target: Tile) => void;
  ownerOf?: (factionCode: string) => string | null;
}) {
  const { forecast, target } = aim;
  const what = forecast.target;
  const take = takeFigure(forecast);
  const fills = entry !== null && reachOf(entry, aim)?.fills === "surely";
  return (
    <button
      aria-label={`${engagementLabel("Aim at", forecast, target, ownerOf)}${fills ? ", filling your CO power" : ""}`}
      aria-pressed={isAimed}
      onClick={() => onAim(target)}
      type="button"
      {...stylex.props(
        styles.target,
        isCard && styles.card,
        isAimed && (isCard ? styles.cardAimed : styles.aimed),
      )}
    >
      {what.type === "unit" ? (
        <UnitSprite
          badge={forecast.healthHidden ? { ...what, health: undefined } : what}
          scale={2}
        />
      ) : null}
      {isNamed || what.type === "tile" ? (
        <span {...stylex.props(styles.name, what.type === "tile" && styles.nameAlone)}>
          {what.name}
        </span>
      ) : null}
      {fills && !isCard ? (
        <span {...stylex.props(styles.fillMark)}>
          <FillStar />
        </span>
      ) : null}
      <span {...stylex.props(styles.figures)}>
        <span>
          Deal <b {...stylex.props(styles.figure)}>{dealFigure(forecast)}</b>
        </span>
        <TakeWords forecast={forecast} take={take} />
      </span>
    </button>
  );
}

function TakeWords({ forecast, take }: { forecast: AttackForecast; take: string | null }) {
  if (take === null) return <span>No reply</span>;
  return (
    <span>
      {/* A commander who answers first is answered for before the strike. */}
      {forecast.counterFirst ? "Take 1st " : "Take "}
      <b {...stylex.props(styles.figure)}>{take}</b>
    </span>
  );
}

/**
 * The forecasts on the board itself: a line at each target in reach, and at
 * the one aimed at a plate with its HP after the strike. They follow their
 * tiles as the board moves, and take no press.
 */
export function BoardForecast({ entry }: { entry: PlayerRosterEntry | null }) {
  const preview = useGameStore((state) => state.attackPreview);
  return preview === null ? null : <BoardLabels entry={entry} preview={preview} />;
}

/** A tile narrower than this gives the plate four tiles, and no boxes. */
const SMALL_TILE = 40;

function BoardLabels({
  entry,
  preview,
}: {
  entry: PlayerRosterEntry | null;
  preview: AttackPreviewChanged;
}) {
  const ref = useRef<HTMLElement>(null);
  const isSmall = useGameStore((state) => (state.boardView?.scale ?? 0) * TILE_PX < SMALL_TILE);
  const attacker = useGameStore((state) => state.inspectedUnit?.position ?? null);

  // Written straight onto the labels in the frame the view changed in, as a
  // menu's place is (`BoardAnchoredPanel`): a render would trail the board.
  useLayoutEffect(() => {
    const root = ref.current;
    if (!root) return;
    const place = () => {
      const view = useGameStore.getState().boardView;
      if (view === null) return;
      const size = TILE_PX * view.scale;
      root.style.setProperty("--tile", `${size}px`);
      const boxOf = ({ x, y }: Tile) => ({
        left: (x - view.view.x) * size,
        top: (y - view.view.y) * size,
        size,
      });
      const labels = Array.from(root.children) as HTMLElement[];
      const places = placeLabels(
        preview.targets.map(({ target }) => boxOf(target)),
        labels.map((label) => ({ width: label.offsetWidth, height: label.offsetHeight })),
        preview.aimed,
        { width: root.clientWidth, height: root.clientHeight },
        attacker ? [boxOf(attacker)] : [],
      );
      for (const [index, label] of labels.entries()) {
        const at = places[index];
        label.style.visibility = at ? "visible" : "hidden";
        if (at) label.style.transform = `translate(${at.left}px, ${at.top}px)`;
      }
    };
    place();
    const observer = new ResizeObserver(place);
    observer.observe(root);
    const unsubscribe = useGameStore.subscribe((state, previous) => {
      if (state.boardView !== previous.boardView) place();
    });
    return () => {
      observer.disconnect();
      unsubscribe();
    };
  }, [attacker, isSmall, preview]);

  return (
    <Stack aria-hidden="true" ref={ref} xstyle={styles.labels}>
      {preview.targets.map((aim, index) => {
        const key = `${aim.target.x},${aim.target.y}`;
        const take = takeFigure(aim.forecast);
        return index === preview.aimed ? (
          <Plate aim={aim} entry={entry} isSmall={isSmall} key={key} preview={preview} />
        ) : (
          <span key={key} {...stylex.props(styles.label)}>
            <span>
              Deal <b {...stylex.props(styles.figure)}>{dealFigure(aim.forecast)}</b>
            </span>
            <TakeWords forecast={aim.forecast} take={take} />
          </span>
        );
      })}
    </Stack>
  );
}

function Plate({
  aim,
  entry,
  isSmall,
  preview,
}: {
  aim: AttackAim;
  entry: PlayerRosterEntry | null;
  isSmall: boolean;
  preview: AttackPreviewChanged;
}) {
  const { forecast } = aim;
  const take = takeFigure(forecast);
  const reach = entry ? reachOf(entry, aim) : null;
  return (
    <span {...stylex.props(styles.label, styles.plate, isSmall && styles.plateSmall)}>
      <span {...stylex.props(styles.plateHead)}>
        <b {...stylex.props(styles.big, isSmall && styles.bigSmall)}>{dealFigure(forecast)}%</b>
        <span {...stylex.props(styles.take)}>
          {take === null ? (
            "No reply"
          ) : (
            <>
              {forecast.counterFirst ? "Take first" : "Take"}
              <b {...stylex.props(styles.takeFigure)}>{take}</b>
            </>
          )}
        </span>
      </span>
      {isSmall ? null : <HealthBoxes forecast={forecast} />}
      <b {...stylex.props(styles.words)}>
        {outcomeWords(forecast)}
        <Reply forecast={forecast} preview={preview} />
      </b>
      {entry && reach && reach.fills !== "no" ? (
        <b {...stylex.props(styles.words, styles.fills)}>
          <FillStar isMaybe={reach.fills === "maybe"} />
          {powerWords(entry, reach)}
        </b>
      ) : null}
    </span>
  );
}

function Reply({ forecast, preview }: { forecast: AttackForecast; preview: AttackPreviewChanged }) {
  const words = replyWords(forecast, preview.attacker?.name ?? "unit");
  return words === null ? null : <span {...stylex.props(styles.reply)}>{words}</span>;
}

/** The target's ten HP after the strike: filled is sure to be left, half might be. */
function HealthBoxes({
  forecast,
  xstyle,
}: {
  forecast: AttackForecast;
  xstyle?: stylex.StyleXStyles;
}) {
  const boxes = healthBoxes(forecast);
  if (boxes === null) return null;
  const { low, high } = forecast.healthLeft!;
  return (
    <span
      aria-label={`${low === high ? low : `${low} to ${high}`} HP left`}
      role="img"
      {...stylex.props(styles.boxes, xstyle)}
    >
      {boxes.map((box, index) => (
        <i
          key={index}
          {...stylex.props(
            styles.box,
            index === 5 && styles.boxHalfway,
            box === "left" && styles.boxLeft,
            box === "might" && styles.boxMight,
          )}
        />
      ))}
    </span>
  );
}

/** Filled where the attack is sure to fill the power, outlined where it might. */
export function FillStar({ isMaybe = false }: { isMaybe?: boolean }) {
  return (
    <svg
      aria-hidden="true"
      fill={isMaybe ? "none" : "currentColor"}
      stroke="currentColor"
      strokeWidth={1.4}
      viewBox="0 0 16 16"
      {...stylex.props(styles.star)}
    >
      <path d="M8 1l2.1 4.6 5 .6-3.7 3.4 1 5L8 12.1l-4.4 2.5 1-5L.9 6.2l5-.6z" />
    </svg>
  );
}

function reachOf(entry: PlayerRosterEntry, aim: AttackAim): PowerReach | null {
  return aim.charge ? powerReach(entry, aim.charge.attacker) : null;
}

function powerWords(entry: PlayerRosterEntry, reach: PowerReach): string {
  const name = powerName(entry, reach.level);
  if (reach.fills === "surely") return `Fills ${name}`;
  return reach.fills === "maybe" ? `Might fill ${name}` : `${shortWords(reach)} short`;
}

/** `0.1 stars`, or `0.3–0.6 stars` where the roll decides. */
export function shortWords({ short }: PowerReach): string {
  const [least, most] = [short.low, short.high].map((stars) => formatStars(Math.max(stars, 0.1)));
  return `${least === most ? least : `${least}–${most}`} stars`;
}

/** The light outline of a target's row: its own words, held back. */
const ROW_EDGE = "color-mix(in srgb, currentColor 45%, transparent)";
const SIDE = pageLayout.sidewaysMedia;

const NARROW = "@container flank (width < 230px)";

const styles = stylex.create({
  block: {
    display: { default: "flex", [flankSize.side]: "none" },
    minBlockSize: 0,
    marginBlockStart: "auto",
  },
  title: {
    flexShrink: 0,
    margin: 0,
    fontSize: { default: "13px", [flankSize.wide]: "16px" },
    fontStretch: "100%",
    fontWeight: 800,
    letterSpacing: 0,
    lineHeight: 1.2,
  },
  rows: {
    display: "grid",
    gridTemplateColumns: "minmax(0, 1fr)",
    minBlockSize: "46px",
    margin: 0,
    padding: 0,
    paddingBlockStart: "2px",
    overflowY: "auto",
    scrollbarColor: "currentColor transparent",
    scrollbarWidth: "thin",
    listStyle: "none",
  },
  target: {
    position: "relative",
    display: "flex",
    alignItems: "center",
    gap: { default: "3px", [flankSize.wide]: "5px" },
    inlineSize: "100%",
    minBlockSize: "46px",
    marginBlockStart: "-2px",
    paddingBlock: 0,
    paddingInlineStart: "4px",
    paddingInlineEnd: { default: "6px", [flankSize.wide]: "14px" },
    borderColor: ROW_EDGE,
    borderStyle: "solid",
    borderWidth: "2px",
    backgroundColor: {
      default: "transparent",
      ":hover": { default: null, [pageLayout.hoverMedia]: "rgb(255 255 255 / 0.1)" },
    },
    color: "inherit",
    fontFamily: "inherit",
    fontSize: { default: "12.5px", [flankSize.wide]: "15px" },
    fontStretch: "88%",
    fontWeight: 600,
    textAlign: "start",
    cursor: "pointer",
    outlineColor: "currentColor",
    outlineOffset: "-5px",
    outlineStyle: { default: "none", ":focus-visible": "solid" },
    outlineWidth: "2px",
  },
  aimed: {
    zIndex: 1,
    borderColor: awbrnVars.mark,
    backgroundColor: awbrnVars.ink900,
    color: awbrnVars.textOnInkStrong,
  },
  name: {
    minInlineSize: 0,
    overflow: "hidden",
    fontSize: { default: "13px", [flankSize.wide]: "17px" },
    fontStretch: "88%",
    fontWeight: 800,
    textOverflow: "ellipsis",
    whiteSpace: "nowrap",
  },
  // A tile has no art to be told by.
  nameAlone: {
    paddingInlineStart: "4px",
  },
  figures: {
    display: "flex",
    flexDirection: { default: "column", [flankSize.wide]: "row" },
    flexShrink: 0,
    gap: { default: "3px", [flankSize.wide]: "14px" },
    marginInlineStart: "auto",
    lineHeight: 1,
    textAlign: "end",
    whiteSpace: "nowrap",
  },
  figure: {
    fontSize: { default: "15px", [flankSize.wide]: "19px" },
    fontStretch: { default: "72%", [flankSize.wide]: "80%" },
    fontVariantNumeric: "tabular-nums",
    fontWeight: 900,
  },
  // On a narrow side it stands over the art: the name needs the room.
  fillMark: {
    position: { default: "static", [NARROW]: "absolute" },
    insetBlockStart: "2px",
    insetInlineStart: "22px",
    lineHeight: 1,
  },
  star: {
    display: "inline-block",
    flexShrink: 0,
    inlineSize: "13px",
    blockSize: "13px",
    marginInlineStart: "2px",
    overflow: "visible",
    verticalAlign: "-2px",
  },

  // On a phone, over the board above the dock: the dock's own ground.
  rise: {
    position: "absolute",
    insetInline: 0,
    insetBlockEnd: "100%",
    paddingBlockStart: "8px",
    paddingInline: { default: "10px", [SIDE]: "8px" },
    backgroundColor: "inherit",
    color: "inherit",
  },
  cards: {
    display: "flex",
    flexDirection: { default: "row", [SIDE]: "column" },
    alignItems: { default: "flex-start", [SIDE]: "stretch" },
    gap: { default: "6px", [SIDE]: 0 },
    maxBlockSize: { default: null, [SIDE]: "134px" },
    margin: 0,
    padding: 0,
    // A row's edge laps the one over it, so the first needs the room.
    paddingBlockStart: { default: 0, [SIDE]: "2px" },
    overflow: "auto",
    scrollbarWidth: "none",
    listStyle: "none",
  },
  cardItem: {
    flexGrow: 1,
    flexShrink: 0,
    flexBasis: { default: "calc((100% - 12px) / 3)", [SIDE]: "auto" },
    minInlineSize: 0,
  },
  // The fourth shows its edge, so the row reads as one that goes on.
  cardItemMany: {
    flexBasis: { default: "calc((100% - 18px) / 3.25)", [SIDE]: "auto" },
  },
  card: {
    minBlockSize: { default: "52px", [SIDE]: "44px" },
    marginBlockStart: { default: 0, [SIDE]: "-2px" },
    paddingInlineEnd: "5px",
    fontSize: "12px",
    fontStretch: "88%",
  },
  // Joined to the strip under the row.
  cardAimed: {
    minBlockSize: { default: "60px", [SIDE]: "44px" },
    paddingBlockEnd: { default: "8px", [SIDE]: 0 },
    borderColor: { default: awbrnVars.ink900, [SIDE]: awbrnVars.mark },
    backgroundColor: awbrnVars.ink900,
    color: awbrnVars.textOnInkStrong,
  },
  strip: {
    gap: "9px",
    paddingBlock: "9px 8px",
    paddingInline: "10px",
    backgroundColor: awbrnVars.ink900,
    color: awbrnVars.textOnInkStrong,
  },
  stripRow: {
    flexWrap: "wrap",
    justifyContent: "space-between",
    gap: "4px 12px",
  },
  stripBoxes: {
    flexGrow: 1,
    flexBasis: "120px",
    maxInlineSize: "230px",
    blockSize: { default: "18px", [SIDE]: "14px" },
  },
  stripWords: {
    fontSize: { default: "13px", [SIDE]: "12.5px" },
    fontWeight: 750,
    lineHeight: 1.2,
  },
  reply: {
    display: "block",
    marginBlockStart: "4px",
    fontWeight: 650,
  },

  labels: {
    position: "absolute",
    inset: 0,
    zIndex: 1,
    overflow: "hidden",
    pointerEvents: "none",
    userSelect: "none",
  },
  label: {
    position: "absolute",
    insetBlockStart: 0,
    insetInlineStart: 0,
    display: "flex",
    gap: "12px",
    paddingBlock: "3px",
    paddingInline: "6px",
    outlineColor: awbrnVars.mark,
    outlineStyle: "solid",
    outlineWidth: "2px",
    backgroundColor: awbrnVars.ink900,
    color: awbrnVars.textOnInkStrong,
    fontSize: "12.5px",
    fontWeight: 600,
    lineHeight: 1.35,
    whiteSpace: "nowrap",
  },
  // Three tiles by two, on the ground beside the target.
  plate: {
    flexDirection: "column",
    justifyContent: "space-between",
    gap: "6px",
    minInlineSize: "calc(var(--tile) * 3 - 4px)",
    minBlockSize: "calc(var(--tile) * 2 - 4px)",
    paddingBlock: "7px 8px",
    paddingInline: "9px",
    lineHeight: 1,
  },
  plateSmall: {
    minInlineSize: "calc(var(--tile) * 4 - 4px)",
    paddingBlock: "6px 7px",
    paddingInline: "7px",
  },
  plateHead: {
    display: "flex",
    alignItems: "flex-end",
    justifyContent: "space-between",
    gap: "12px",
  },
  big: {
    fontSize: "36px",
    fontStretch: "62%",
    fontVariantNumeric: "tabular-nums",
    fontWeight: 900,
    lineHeight: 0.86,
  },
  bigSmall: {
    fontSize: "30px",
  },
  take: {
    display: "grid",
    gap: "3px",
    fontSize: "12px",
    fontWeight: 700,
    textAlign: "end",
  },
  takeFigure: {
    fontSize: "18px",
    fontStretch: "62%",
    fontVariantNumeric: "tabular-nums",
    fontWeight: 900,
    lineHeight: 0.9,
  },
  words: {
    fontSize: "12.5px",
    fontWeight: 700,
  },
  fills: {
    display: "flex",
    alignItems: "center",
    gap: "5px",
    fontWeight: 800,
  },
  boxes: {
    display: "flex",
    gap: "2px",
    blockSize: "14px",
  },
  box: {
    flexGrow: 1,
    flexBasis: 0,
    borderColor: awbrnVars.textTertiary,
    borderStyle: "solid",
    borderWidth: "2px",
  },
  boxHalfway: {
    marginInlineStart: "4px",
  },
  boxLeft: {
    borderColor: awbrnVars.mark,
    backgroundColor: awbrnVars.mark,
  },
  boxMight: {
    borderColor: awbrnVars.textTertiary,
    backgroundColor: awbrnVars.textTertiary,
  },
});
