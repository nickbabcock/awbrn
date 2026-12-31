import { useLayoutEffect, useMemo, useRef } from "react";
import { PowerStars, powerName } from "#/matches/components/Armies.tsx";
import { uiAtlasSpriteStyle, unitSpriteSize, unitSpriteStyle } from "#/components/game_sprites.ts";
import {
  aimedAttack,
  dealFigure,
  engagementLabel,
  healthBoxes,
  outcomeWords,
  replyWords,
  takeFigure,
} from "#/matches/components/attack_forecast.ts";
import { placeLabels } from "#/matches/components/target_labels.ts";
import { TILE_PX } from "#/matches/components/tile_anchor.ts";
import { useCoverReport } from "#/matches/components/useBoardCover.ts";
import { useGameStore } from "#/engine/store.ts";
import { powerReach, type PowerReach } from "#/replay/power_meter.ts";
import type {
  AttackAim,
  AttackForecast,
  AttackPreview,
  PlayerRosterEntry,
  Tile,
  UnitBadge,
} from "#/wasm/awbrn_wasm.js";
import { css } from "#styled/css";
import { VisuallyHidden } from "#styled/jsx";
import type { SystemStyleObject } from "#styled/types";

/** What the targets in reach need besides the forecasts. */
interface TargetsProps {
  /** The army that fires, whose power the attack may fill. */
  entry: PlayerRosterEntry | null;
  onAim: (target: Tile) => void;
  ownerOf?: (factionCode: string) => string | null;
  preview: AttackPreview;
}

/**
 * The targets in reach on a phone, a card each over the board's foot. The board is told how
 * much of its foot they cover.
 */
export function PhoneTargets({
  onCover,
  ...targets
}: TargetsProps & { onCover: ((top: number | null) => void) | undefined }) {
  const { entry, onAim, ownerOf, preview } = targets;
  const ref = useRef<HTMLDivElement>(null);
  useCoverReport(ref, onCover);
  const aimed = aimedAttack(preview);
  const rowRef = useRef<HTMLUListElement>(null);
  useLayoutEffect(() => {
    // The row alone scrolls: `scrollIntoView` would scroll the page too.
    const row = rowRef.current;
    const card = row?.children[preview.aimed ?? -1] as HTMLElement | undefined;
    if (!row || !card) return;
    const across = card.offsetLeft - row.offsetLeft;
    if (across < row.scrollLeft || across + card.offsetWidth > row.scrollLeft + row.clientWidth) {
      row.scrollLeft = across;
    }
    const down = card.offsetTop - row.offsetTop;
    if (down < row.scrollTop || down + card.offsetHeight > row.scrollTop + row.clientHeight) {
      row.scrollTop = down;
    }
  }, [preview.aimed]);
  const reach = aimed ? reachOf(entry, aimed) : null;
  const lines = aimed ? forecastLines(aimed.forecast, preview.attacker, entry, reach) : [];
  return (
    <div aria-label="In reach" ref={ref} role="group" className={css(styles.rise)}>
      <ul ref={rowRef} className={css(styles.cards)}>
        {preview.targets.map((aim, index) => (
          <li
            key={`${aim.target.x},${aim.target.y}`}
            className={css(styles.cardItem, preview.targets.length > 3 && styles.cardItemMany)}
          >
            <TargetKey
              aim={aim}
              entry={entry}
              isAimed={index === preview.aimed}
              onAim={onAim}
              ownerOf={ownerOf}
            />
          </li>
        ))}
      </ul>
      {aimed === null ? null : (
        <div className={css(styles.strip)}>
          {healthBoxes(aimed.forecast) === null && !(entry && reach) ? null : (
            <div className={css(styles.stripRow)}>
              <HealthBoxes forecast={aimed.forecast} css={styles.stripBoxes} />
              {entry && reach ? (
                <PowerStars entry={entry} gain={aimed.charge?.attacker} size={20} />
              ) : null}
            </div>
          )}
          {lines.map((line) => (
            <b key={line} className={css(styles.stripWords)}>
              {line}
            </b>
          ))}
        </div>
      )}
    </div>
  );
}

/** One target: its art, what it is dealt and what it deals back. */
function TargetKey({
  aim,
  entry,
  isAimed,
  onAim,
  ownerOf,
}: {
  aim: AttackAim;
  entry: PlayerRosterEntry | null;
  isAimed: boolean;
  onAim: (target: Tile) => void;
  ownerOf?: (factionCode: string) => string | null;
}) {
  const { forecast, target } = aim;
  const what = forecast.target;
  const fills = reachOf(entry, aim)?.fills === "surely";
  return (
    <button
      aria-label={`${engagementLabel("Aim at", forecast, target, ownerOf)}${fills ? ", filling your CO power" : ""}`}
      aria-pressed={isAimed}
      onClick={() => onAim(target)}
      type="button"
      className={css(styles.card, isAimed && styles.cardAimed)}
    >
      {what.type === "unit" ? (
        <UnitSprite badge={what} scale={2} />
      ) : (
        // A tile has no art to be told by.
        <span className={css(styles.name)}>{what.name}</span>
      )}
      <ExchangeFigures forecast={forecast} isAimed={isAimed} />
    </button>
  );
}

/** An exchange at the end of a key, one figure over the other. */
export function ExchangeFigures({
  forecast,
  isAimed,
}: {
  forecast: AttackForecast;
  isAimed?: boolean;
}) {
  return (
    <span className={css(styles.figures)}>
      <Exchange forecast={forecast} isAimed={isAimed} />
    </span>
  );
}

/** What the target is dealt, and what it deals back. The one aimed at says its end elsewhere. */
function Exchange({ forecast, isAimed = false }: { forecast: AttackForecast; isAimed?: boolean }) {
  const take = takeFigure(forecast);
  return (
    <>
      <b className={css(styles.figure)}>
        {forecast.fate === "falls" && !isAimed ? "Destroyed" : `${dealFigure(forecast)}%`}
      </b>
      {take === null ? null : (
        <span>
          {/* A commander who answers first is answered for before the strike. */}
          {forecast.reply?.first ? "Take first " : "Take "}
          <b className={css(styles.figure, styles.takeSmall)}>{take}</b>
        </span>
      )}
    </>
  );
}

/**
 * The forecasts on the board itself, following their tiles: a line at each target in reach, a
 * plate at the one aimed at. They take no press.
 */
export function BoardForecast({
  entry,
  ownerOf,
}: {
  entry: PlayerRosterEntry | null;
  ownerOf?: (factionCode: string) => string | null;
}) {
  const preview = useGameStore((state) => state.attackPreview);
  if (preview === null) return null;
  return (
    <>
      <BoardLabels entry={entry} preview={preview} />
      <VisuallyHidden>
        <ul aria-label="In reach">
          {preview.targets.map(({ forecast, target }) => (
            <li key={`${target.x},${target.y}`}>
              {engagementLabel("Fire", forecast, target, ownerOf)}
            </li>
          ))}
        </ul>
      </VisuallyHidden>
    </>
  );
}

/** A tile narrower than this gives the plate four tiles, and no boxes. */
const SMALL_TILE = 40;

function BoardLabels({
  entry,
  preview,
}: {
  entry: PlayerRosterEntry | null;
  preview: AttackPreview;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const isSmall = useGameStore((state) => (state.boardView?.scale ?? 0) * TILE_PX < SMALL_TILE);
  // A tile that never moves is told of only when it is aimed at.
  const shown = useMemo(
    () =>
      preview.targets.filter(
        (aim, index) => index === preview.aimed || aim.forecast.target.type === "unit",
      ),
    [preview],
  );
  const aimed = shown.indexOf(preview.targets[preview.aimed ?? -1]!);
  const inHand = useGameStore((state) => state.inspectedUnit?.position);

  // Written straight onto the labels in the frame the view changed in, as a
  // menu's place is (`BoardAnchoredMenu`): a render would trail the board.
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
        shown.map(({ target }) => boxOf(target)),
        labels.map((label) => ({ width: label.offsetWidth, height: label.offsetHeight })),
        aimed === -1 ? undefined : aimed,
        { width: root.clientWidth, height: root.clientHeight },
        preview.units.map(boxOf),
        preview.route.map(boxOf),
        inHand && boxOf(inHand),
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
  }, [aimed, inHand, isSmall, preview, shown]);

  return (
    <div aria-hidden="true" data-forecasts="" ref={ref} className={css(styles.labels)}>
      {shown.map((aim, index) => {
        const key = `${aim.target.x},${aim.target.y}`;
        return index === aimed ? (
          <Plate aim={aim} entry={entry} isSmall={isSmall} key={key} preview={preview} />
        ) : (
          <span key={key} className={css(styles.label, aimed !== -1 && styles.labelQuiet)}>
            <Exchange forecast={aim.forecast} />
          </span>
        );
      })}
    </div>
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
  preview: AttackPreview;
}) {
  const { forecast } = aim;
  const take = takeFigure(forecast);
  return (
    <span className={css(styles.label, styles.plate, isSmall && styles.plateSmall)}>
      <span className={css(styles.plateHead)}>
        <b className={css(styles.big, isSmall && styles.bigSmall)}>{dealFigure(forecast)}%</b>
        {take === null ? null : (
          <span className={css(styles.take)}>
            {forecast.reply?.first ? "Take first" : "Take"}
            <b className={css(styles.takeFigure)}>{take}</b>
          </span>
        )}
      </span>
      {isSmall ? null : <HealthBoxes forecast={forecast} />}
      {forecastLines(forecast, preview.attacker, entry, reachOf(entry, aim)).map((line) => (
        <b key={line} className={css(styles.words)}>
          {line}
        </b>
      ))}
    </span>
  );
}

/** What the figures and the boxes leave unsaid of the attack, a line each. */
function forecastLines(
  forecast: AttackForecast,
  attacker: UnitBadge,
  entry: PlayerRosterEntry | null,
  reach: PowerReach | null,
): string[] {
  return [
    outcomeWords(forecast),
    replyWords(forecast, attacker.name),
    entry === null || reach === null || reach.fills === "no"
      ? null
      : `${reach.fills === "surely" ? "Fills" : "Might fill"} ${powerName(entry, reach.level)}`,
  ].filter((line) => line !== null);
}

/** The target's ten HP after the strike: filled is sure to be left, half might be. */
function HealthBoxes({
  forecast,
  css: cssProp,
}: {
  forecast: AttackForecast;
  css?: SystemStyleObject;
}) {
  const boxes = healthBoxes(forecast);
  if (boxes === null) return null;
  const { low, high } = forecast.healthLeft!;
  return (
    <span
      aria-label={`${low === high ? low : `${low} to ${high}`} HP left`}
      role="img"
      className={css(styles.boxes, cssProp)}
    >
      {boxes.map((box, index) => (
        <i
          key={index}
          className={css(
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

function reachOf(entry: PlayerRosterEntry | null, aim: AttackAim): PowerReach | null {
  return entry && aim.charge ? powerReach(entry, aim.charge.attacker) : null;
}

/** The health at which the board stops drawing a number on a unit. */
const FULL_HEALTH = 10;

/** A unit as the board draws it, wearing its health in the corner once it is not whole. */
export function UnitSprite({ badge, scale }: { badge: UnitBadge; scale: 1 | 2 }) {
  const sprite = unitSpriteStyle(badge.unit, badge.factionCode, scale);
  if (!sprite) return null;
  const digit =
    badge.health === undefined
      ? uiAtlasSpriteStyle("Healthv2/Question.png", scale)
      : badge.health < FULL_HEALTH
        ? uiAtlasSpriteStyle(`Healthv2/${badge.health}.png`, scale)
        : null;
  return (
    <span className={css(styles.unitSprite)} style={unitSpriteSize(scale)}>
      {/* Raw spans: the sprite and its digit are inline atlas crops. */}
      <span aria-hidden="true" style={sprite} className={css(styles.sprite)} />
      {digit ? <span aria-hidden="true" style={digit} className={css(styles.healthDigit)} /> : null}
    </span>
  );
}

const styles = {
  unitSprite: css.raw({
    flexDirection: "column",
    position: "relative",
    display: "block",
    flex: "0 0 auto",
  }),
  sprite: css.raw({ display: "block" }),
  healthDigit: css.raw({
    position: "absolute",
    insetInlineEnd: "0",
    insetBlockEnd: "0",
    display: "block",
  }),
  name: css.raw({
    minInlineSize: "0",
    paddingInlineStart: "1",
    overflow: "hidden",
    fontSize: "13",
    fontStretch: "88%",
    fontWeight: "800",
    textOverflow: "ellipsis",
    whiteSpace: "nowrap",
  }),
  figures: css.raw({
    display: "flex",
    flexDirection: "column",
    flexShrink: "0",
    gap: "[3px]",
    marginInlineStart: "auto",
    fontSize: "12",
    fontStretch: "88%",
    fontWeight: "600",
    lineHeight: "1",
    textAlign: "end",
    whiteSpace: "nowrap",
  }),
  figure: css.raw({
    fontSize: "20",
    fontStretch: "66%",
    fontVariantNumeric: "tabular-nums",
    fontWeight: "900",
    lineHeight: "1",
  }),
  takeSmall: css.raw({ fontSize: "16" }),
  // On a phone, over the board above the dock: the dock's own ground.
  rise: css.raw({
    display: "flex",
    flexDirection: "column",
    gap: "0",
    position: "absolute",
    insetInline: "0",
    insetBlockEnd: "100%",
    paddingBlock: "2",
    paddingInline: { base: "2.5", _sideways: "2" },
    backgroundColor: "inherit",
    color: "inherit",
  }),
  cards: css.raw({
    display: "flex",
    flexDirection: { base: "row", _sideways: "column" },
    alignItems: { base: "flex-start", _sideways: "stretch" },
    gap: { base: "1.5", _sideways: "0" },
    maxBlockSize: { _sideways: "134px" },
    margin: "0",
    padding: "0",
    // A row's edge laps the one over it, so the first needs the room.
    paddingBlockStart: { base: "0", _sideways: "0.5" },
    overflow: "auto",
    scrollbarWidth: "none",
    listStyle: "none",
  }),
  cardItem: css.raw({
    flexGrow: "1",
    flexShrink: { base: "1", _sideways: "0" },
    flexBasis: { base: "calc((100% - 12px) / 3)", _sideways: "auto" },
    minInlineSize: { base: "max-content", _sideways: "0" },
  }),
  // The fourth shows its edge, so the row reads as one that goes on.
  cardItemMany: css.raw({
    flexShrink: { base: "0", _sideways: "0" },
    flexBasis: { base: "calc((100% - 18px) / 3.25)", _sideways: "auto" },
  }),
  card: css.raw({
    position: "relative",
    display: "flex",
    alignItems: "center",
    gap: "[3px]",
    inlineSize: "100%",
    minBlockSize: { base: "52px", _sideways: "44px" },
    marginBlockStart: { base: "0", _sideways: "[-2px]" },
    paddingBlock: "0",
    paddingInlineStart: "1",
    paddingInlineEnd: "[7px]",
    borderColor: "[color-mix(in srgb, currentColor 45%, transparent)]",
    borderStyle: "solid",
    borderWidth: "2px",
    backgroundColor: { base: "transparent", _hover: "[rgb(255 255 255 / 0.1)]" },
    color: "inherit",
    fontSize: "12",
    fontStretch: "88%",
    fontWeight: "600",
    textAlign: "start",
    cursor: "pointer",
    outlineColor: "currentColor",
    outlineOffset: "-5px",
    outlineStyle: { base: "none", _focusVisible: "solid" },
    outlineWidth: "2px",
  }),
  // Joined to the strip under the row.
  cardAimed: css.raw({
    minBlockSize: { base: "60px", _sideways: "44px" },
    paddingBlockEnd: { base: "2", _sideways: "0" },
    borderColor: { base: "ink.900", _sideways: "mark" },
    backgroundColor: { base: "ink.900", _hover: "ink.900" },
    color: "text",
  }),
  strip: css.raw({
    display: "flex",
    flexDirection: "column",
    gap: "[9px]",
    paddingBlock: "[9px 8px]",
    paddingInline: "2.5",
    backgroundColor: "ink.900",
    color: "text",
  }),
  stripRow: css.raw({
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    gap: "4",
  }),
  stripBoxes: css.raw({
    flexGrow: "1",
    flexBasis: "120px",
    blockSize: { base: "18px", _sideways: "14px" },
  }),
  stripWords: css.raw({
    fontSize: { base: "13", _sideways: "12.5" },
    fontWeight: "750",
    lineHeight: "1.2",
  }),
  labels: css.raw({
    display: "flex",
    flexDirection: "column",
    position: "absolute",
    inset: "0",
    zIndex: "1",
    overflow: "hidden",
    pointerEvents: "none",
    userSelect: "none",
  }),
  label: css.raw({
    position: "absolute",
    insetBlockStart: "0",
    insetInlineStart: "0",
    display: "flex",
    alignItems: "baseline",
    gap: "[9px]",
    paddingBlock: "[3px]",
    paddingInline: "1.5",
    outlineColor: "mark",
    outlineStyle: "solid",
    outlineWidth: "2px",
    backgroundColor: "ink.900",
    color: "text",
    fontSize: "12.5",
    fontWeight: "600",
    lineHeight: "1.35",
    whiteSpace: "nowrap",
  }),
  // Another target is aimed at. The ground stays whole, so the figures still read.
  labelQuiet: css.raw({ outlineColor: "ink.600", color: "ink.600" }),
  // Three tiles wide, on the ground beside the target.
  plate: css.raw({
    alignItems: "stretch",
    flexDirection: "column",
    justifyContent: "space-between",
    gap: "1.5",
    minInlineSize: "calc(var(--tile) * 3 - 4px)",
    paddingBlock: "[7px 8px]",
    paddingInline: "[9px]",
    lineHeight: "1",
  }),
  plateSmall: css.raw({
    minInlineSize: "calc(var(--tile) * 4 - 4px)",
    paddingBlock: "[6px 7px]",
    paddingInline: "[7px]",
  }),
  plateHead: css.raw({
    display: "flex",
    alignItems: "flex-end",
    justifyContent: "space-between",
    gap: "3",
  }),
  big: css.raw({
    fontSize: "[36px]",
    fontStretch: "62%",
    fontVariantNumeric: "tabular-nums",
    fontWeight: "900",
    lineHeight: "0.86",
  }),
  bigSmall: css.raw({ fontSize: "[30px]" }),
  take: css.raw({
    display: "grid",
    gap: "[3px]",
    fontSize: "12",
    fontWeight: "700",
    textAlign: "end",
  }),
  takeFigure: css.raw({
    fontSize: "18",
    fontStretch: "62%",
    fontVariantNumeric: "tabular-nums",
    fontWeight: "900",
    lineHeight: "0.9",
  }),
  words: css.raw({ fontSize: "12.5", fontWeight: "700" }),
  boxes: css.raw({ display: "flex", gap: "0.5", blockSize: "14px" }),
  box: css.raw({
    flexGrow: "1",
    flexBasis: "0",
    borderColor: "text.tertiary",
    borderStyle: "solid",
    borderWidth: "2px",
  }),
  boxHalfway: css.raw({ marginInlineStart: "1" }),
  boxLeft: css.raw({ borderColor: "mark", backgroundColor: "mark" }),
  boxMight: css.raw({ borderColor: "text.tertiary", backgroundColor: "text.tertiary" }),
};
