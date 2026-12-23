import { Text } from "@astryxdesign/core/Text";
import { HStack, Stack } from "@astryxdesign/core/Stack";
import { Icon } from "@astryxdesign/core/Icon";
import { focusVars, spacingVars } from "@astryxdesign/core/theme/tokens.stylex";
import * as stylex from "@stylexjs/stylex";
import { memo, useEffect, useRef, useState } from "react";
import { FactionCrest } from "#/components/FactionCrest.tsx";
import { unitSpriteSize, unitSpriteStyle } from "#/components/game_sprites.ts";
import { callName, ownerNames, type MatchArmy } from "#/matches/match_armies.ts";
import { flankSize } from "#/matches/components/flank.stylex.ts";
import { lineUnit, type LineReader } from "#/matches/log_line.ts";
import type { Viewer } from "./transition_summary.ts";
import { awbrnVars } from "#/themes/awbrnTokens.stylex.ts";
import { Button } from "#/ui/Button.tsx";
import { figureStyles } from "#/ui/Figure.tsx";
import { IconBack, IconNext } from "#/ui/icons.tsx";
import { ModalSheet } from "#/ui/ModalSheet.tsx";
import { pageLayout } from "#/ui/pageLayout.stylex.ts";
import type { UnitKind } from "#/wasm/awbrn_wasm.js";
import { unitName } from "#/matches/unit_rules.ts";
import { lineWords, rowWords, summaryWords } from "./board_announcements.ts";
import {
  actionDay,
  dayLines,
  logDays,
  turnLines,
  type DayLine,
  type LogBoundary,
} from "./turn_log.ts";

/**
 * The turn being read, one line for each action (number, sprite, verb,
 * coordinates), the moment being read lifted and the ones after it dimmed.
 * Live, it is the last turn: on your own turn, the one before it. Every line
 * is a review target.
 */
export function TurnLog({
  armies,
  boundaries,
  currentIndex,
  isDisabled = false,
  onSeek,
  skipSlot = null,
  viewer,
}: {
  armies: readonly MatchArmy[];
  /** Who the lines are said to: a seat, or somebody watching. */
  viewer: Viewer;
  boundaries: readonly LogBoundary[];
  /** The boundary being read; the far end while the game is live. */
  currentIndex: number;
  isDisabled?: boolean;
  onSeek: (index: number) => void;
  /** The seat whose own turn it is, live, whose actions are passed over. */
  skipSlot?: number | null;
}) {
  const lines = turnLines(boundaries, currentIndex, skipSlot);
  const [first] = lines;
  if (first === undefined) return null;
  const army = armyFor(armies, first.actingSlot);
  const isLast = lines.at(-1)!.index === boundaries.length - 1 || skipSlot !== null;
  const turn = isLast ? (army?.isActive ? "turn" : "last turn") : `turn, day ${first.day}`;
  const title = army ? `${callName(army, armies)}'s ${turn}` : `Day ${first.day}`;

  return (
    <section aria-label={title} {...stylex.props(styles.log)}>
      <h2 {...stylex.props(styles.title)}>{title}</h2>
      <LogList
        armies={armies}
        currentIndex={currentIndex}
        isDisabled={isDisabled}
        lines={lines}
        onSeek={onSeek}
        tone="ink"
        viewer={viewer}
      />
    </section>
  );
}

/**
 * The log on a phone: a sheet over the board holding one day, `6 / 11` in its
 * head, and the days either side under it.
 */
export function TurnLogSheet({
  armies,
  boundaries,
  currentIndex,
  isDisabled = false,
  isOpen,
  onOpenChange,
  onSeek,
  viewer,
}: {
  armies: readonly MatchArmy[];
  viewer: Viewer;
  boundaries: readonly LogBoundary[];
  currentIndex: number;
  isDisabled?: boolean;
  isOpen: boolean;
  onOpenChange: (isOpen: boolean) => void;
  onSeek: (index: number) => void;
}) {
  const currentDay = actionDay(boundaries, currentIndex);
  const [shownDay, setShownDay] = useState(currentDay);
  // The sheet opens on the day being read, and follows it while it is open.
  useEffect(() => {
    setShownDay(currentDay);
  }, [currentDay, isOpen]);

  const day = shownDay ?? currentDay;
  const days = logDays(boundaries);
  const at = day === null ? -1 : days.indexOf(day);
  const lines = day === null ? [] : dayLines(boundaries, day);
  const now = lines.find((line) => line.index === currentIndex) ?? null;
  const previousDay = at > 0 ? days[at - 1] : undefined;
  const nextDay = at >= 0 && at < days.length - 1 ? days[at + 1] : undefined;

  return (
    <ModalSheet
      footer={
        <Stack as="span" xstyle={styles.days}>
          <Button
            icon={<Icon icon={IconBack} />}
            isDisabled={previousDay === undefined}
            label={previousDay === undefined ? "Earlier day" : `Day ${previousDay}`}
            onClick={() => setShownDay(previousDay ?? null)}
            variant="secondary"
            xstyle={styles.dayKey}
          />
          <Button
            endContent={<Icon icon={IconNext} />}
            isDisabled={nextDay === undefined}
            label={nextDay === undefined ? "Later day" : `Day ${nextDay}`}
            onClick={() => setShownDay(nextDay ?? null)}
            variant="secondary"
            xstyle={styles.dayKey}
          />
        </Stack>
      }
      headMeta={now ? `${now.number} / ${lines.length}` : undefined}
      isOpen={isOpen}
      onOpenChange={onOpenChange}
      title={day === null ? "Log" : `Day ${day}`}
    >
      <LogList
        armies={armies}
        currentIndex={currentIndex}
        isDisabled={isDisabled}
        lines={lines}
        onSeek={onSeek}
        tone="paper"
        viewer={viewer}
      />
    </ModalSheet>
  );
}

/**
 * The moment being read, as the phone replay's action line says it:
 * `6 [sprite] Attacks`. Null at the opening, where nothing has happened yet.
 */
export function LogMoment({
  armies,
  boundaries,
  currentIndex,
  viewer,
}: {
  armies: readonly MatchArmy[];
  viewer: Viewer;
  boundaries: readonly LogBoundary[];
  currentIndex: number;
}) {
  const day = actionDay(boundaries, currentIndex);
  if (day === null || currentIndex === 0) return null;
  const line = dayLines(boundaries, day).find((each) => each.index === currentIndex);
  if (!line) return null;
  const army = armyFor(armies, line.actingSlot);
  const reader = { viewer, names: ownerNames(armies) };
  return (
    <HStack as="span" xstyle={styles.moment}>
      <Text color="inherit" type="inherit" xstyle={[figureStyles.figure, styles.momentNumber]}>
        {line.number}
      </Text>
      <LineArt
        factionCode={army?.entry.displayFactionCode ?? null}
        unit={line.summary ? lineUnit(line.summary) : null}
      />
      <Text color="inherit" type="inherit" xstyle={styles.verb}>
        {lineVerb(line, army ? callName(army, armies) : null, reader)}
      </Text>
    </HStack>
  );
}

function LogList({
  armies,
  currentIndex,
  isDisabled,
  lines,
  onSeek,
  tone,
  viewer,
}: {
  armies: readonly MatchArmy[];
  viewer: Viewer;
  currentIndex: number;
  isDisabled: boolean;
  lines: DayLine[];
  onSeek: (index: number) => void;
  tone: "ink" | "paper";
}) {
  const listRef = useRef<HTMLOListElement>(null);

  // The lifted line stays in view as the reading moves, and as the list is
  // given more or less room. The list alone scrolls: `scrollIntoView` would
  // scroll what it stands in too.
  useEffect(() => {
    const list = listRef.current;
    if (!list) return;
    const keep = () => {
      const row = list.querySelector<HTMLElement>('[aria-current="step"]');
      if (!row) return;
      const shown = list.getBoundingClientRect();
      const place = row.getBoundingClientRect();
      if (place.top < shown.top) list.scrollTop += place.top - shown.top;
      else if (place.bottom > shown.bottom) list.scrollTop += place.bottom - shown.bottom;
    };
    keep();
    const observer = new ResizeObserver(keep);
    observer.observe(list);
    return () => observer.disconnect();
  }, [currentIndex]);

  // Rows are kept from one moment to the next, so a drag redraws only the
  // rows it lifts or dims, not the whole day.
  const onSeekRef = useRef(onSeek);
  onSeekRef.current = onSeek;
  const [seek] = useState(() => (index: number) => onSeekRef.current(index));

  const isPaper = tone === "paper";
  const reader = { viewer, names: ownerNames(armies) };
  return (
    <ol ref={listRef} {...stylex.props(styles.list, isPaper && styles.listPaper)}>
      {lines.map((line) => {
        const army = armyFor(armies, line.actingSlot);
        const armyName = army ? callName(army, armies) : null;
        const verb = lineVerb(line, armyName, reader);
        const words = line.summary ? lineWords(line.summary, reader) : null;
        return (
          <LogRow
            factionCode={army?.entry.displayFactionCode ?? null}
            index={line.index}
            isDisabled={isDisabled}
            isLater={line.index > currentIndex}
            isNow={line.index === currentIndex}
            isPaper={isPaper}
            key={line.index}
            number={line.number}
            label={line.summary ? summaryWords(line.summary, armyName, reader) : verb}
            onSeek={seek}
            tile={words?.tile ? `${words.tile.x + 1},${words.tile.y + 1}` : null}
            unit={words?.unit ?? null}
            verb={
              words?.unit && !words.object ? `${unitName(words.unit)} ${lowerFirst(verb)}` : verb
            }
          />
        );
      })}
    </ol>
  );
}

const LogRow = memo(function LogRow({
  factionCode,
  index,
  isDisabled,
  isLater,
  isNow,
  isPaper,
  label,
  number,
  onSeek,
  tile,
  unit,
  verb,
}: {
  factionCode: string | null;
  index: number;
  isDisabled: boolean;
  isLater: boolean;
  isNow: boolean;
  isPaper: boolean;
  /** The line as an announcement says it, naming the army that acted. */
  label: string;
  number: number;
  onSeek: (index: number) => void;
  /** The tile it happened on, as the row shows it. */
  tile: string | null;
  /** The unit that acted, which the row draws. */
  unit: UnitKind | null;
  verb: string;
}) {
  return (
    <li>
      <button
        aria-current={isNow ? "step" : undefined}
        aria-label={`${number}. ${label}`}
        // Marked rather than disabled, so a row pressed keeps the focus
        // while it waits.
        aria-disabled={isDisabled || undefined}
        onClick={() => {
          if (!isDisabled) onSeek(index);
        }}
        type="button"
        {...stylex.props(
          styles.row,
          isPaper && styles.rowPaper,
          isLater && (isPaper ? styles.laterPaper : styles.later),
          isNow && (isPaper ? styles.nowPaper : styles.now),
        )}
      >
        <Text
          color="inherit"
          type="inherit"
          xstyle={[figureStyles.figure, styles.small, isPaper && styles.smallPaper]}
        >
          {number}
        </Text>
        <HStack as="span" xstyle={[styles.art, isLater && styles.artLater]}>
          <LineArt factionCode={factionCode} unit={unit} />
        </HStack>
        <Text color="inherit" type="inherit" xstyle={styles.verb}>
          {verb}
        </Text>
        <Text
          color="inherit"
          type="inherit"
          xstyle={[figureStyles.figure, styles.small, styles.tile, isPaper && styles.smallPaper]}
        >
          {tile}
        </Text>
      </button>
    </li>
  );
});

/** The unit that acted where the outline names it, else the army's crest. */
function LineArt({ factionCode, unit }: { factionCode: string | null; unit: UnitKind | null }) {
  if (unit !== null && factionCode !== null) {
    const sprite = unitSpriteStyle(unit, factionCode, 1);
    if (sprite) {
      return (
        <Stack
          aria-hidden="true"
          as="span"
          height={unitSpriteSize(1).height}
          width={unitSpriteSize(1).width}
          xstyle={styles.sprite}
        >
          {/* Raw span: an inline atlas crop. */}
          <span style={sprite} {...stylex.props(styles.spriteArt)} />
        </Stack>
      );
    }
  }
  if (factionCode === null) return null;
  return <FactionCrest factionCode={factionCode} size={16} />;
}

/** What the line says: what the action did, or who acted where it is not named. */
function lineVerb(line: DayLine, armyName: string | null, reader: LineReader): string {
  if (line.summary) return rowWords(line.summary, reader);
  return armyName ? `${armyName} acted` : "Action";
}

/** A row's words after the unit that acted, which it names where nothing else is named. */
function lowerFirst(words: string): string {
  return words.charAt(0).toLowerCase() + words.slice(1);
}

function armyFor(armies: readonly MatchArmy[], slot: number | null): MatchArmy | null {
  if (slot === null) return null;
  return armies.find((army) => army.entry.playerId === slot) ?? null;
}

/** A side with no room for a row's words and where it happened. */
const NARROW = "@container flank (width < 210px)";

const styles = stylex.create({
  // The log takes what its side has left, and scrolls inside it, so the keys
  // under it stay put.
  log: {
    display: { default: "flex", [flankSize.side]: "none" },
    flexDirection: "column",
    flexShrink: 1,
    gap: "3px",
    minBlockSize: 0,
    marginBlockStart: "auto",
  },
  title: {
    flexShrink: 0,
    margin: 0,
    overflow: "hidden",
    fontSize: { default: "13px", [flankSize.wide]: "16px" },
    fontStretch: "100%",
    fontWeight: 800,
    letterSpacing: 0,
    lineHeight: 1.2,
    textOverflow: "ellipsis",
    whiteSpace: "nowrap",
  },
  list: {
    display: "grid",
    alignContent: "start",
    minBlockSize: 0,
    margin: 0,
    padding: 0,
    marginInline: "-8px",
    overflowY: "auto",
    scrollbarColor: "currentColor transparent",
    scrollbarWidth: "thin",
    listStyle: "none",
  },
  // On a phone the day scrolls under the sheet's head and above its day keys.
  listPaper: {
    gap: spacingVars["--spacing-0-5"],
    marginInline: 0,
    paddingInline: spacingVars["--spacing-2"],
    maxBlockSize: "min(56dvh, 520px)",
    paddingBlock: spacingVars["--spacing-1-5"],
  },
  row: {
    display: "grid",
    gridTemplateColumns: "2ch 16px minmax(0, 1fr) auto",
    alignItems: "center",
    gap: "6px",
    inlineSize: "100%",
    minBlockSize: {
      default: "26px",
      [flankSize.wide]: "30px",
      [pageLayout.coarseMedia]: "44px",
    },
    margin: 0,
    paddingBlock: 0,
    paddingInline: spacingVars["--spacing-2"],
    borderStyle: "none",
    backgroundColor: {
      default: "transparent",
      ":hover:not([aria-disabled='true'])": {
        default: null,
        [pageLayout.hoverMedia]: "color-mix(in srgb, currentColor 14%, transparent)",
      },
      ":active:not([aria-disabled='true'])": "color-mix(in srgb, currentColor 14%, transparent)",
    },
    color: "inherit",
    fontFamily: "inherit",
    fontSize: { default: "13px", [flankSize.wide]: "15.5px" },
    fontWeight: 550,
    textAlign: "start",
    cursor: {
      default: "pointer",
      ":is([aria-disabled='true'])": "default",
    },
    transitionProperty: "background-color",
    transitionDuration: {
      default: "90ms",
      [pageLayout.reducedMotionMedia]: "0s",
    },
    transitionTimingFunction: awbrnVars.easeStep,
    outlineColor: awbrnVars.mark,
    outlineOffset: "-2px",
    outlineStyle: {
      default: "none",
      ":focus-visible": "solid",
    },
    outlineWidth: "2px",
  },
  rowPaper: {
    gap: awbrnVars.spacing2_5,
    minBlockSize: "48px",
    paddingInline: awbrnVars.spacing2_5,
    backgroundColor: {
      default: "transparent",
      ":hover:not([aria-disabled='true'])": {
        default: null,
        [pageLayout.hoverMedia]: awbrnVars.paperWell,
      },
      ":active:not([aria-disabled='true'])": awbrnVars.paperWell,
    },
    color: awbrnVars.textOnInkStrong,
    fontSize: awbrnVars.text14_5,
    outlineColor: focusVars["--focus-outline-color"],
  },
  now: {
    backgroundColor: awbrnVars.ink900,
    color: awbrnVars.textOnInkStrong,
  },
  nowPaper: {
    backgroundColor: {
      default: awbrnVars.paper,
      ":hover:not([aria-disabled='true'])": {
        default: null,
        [pageLayout.hoverMedia]: awbrnVars.paper,
      },
      ":active:not([aria-disabled='true'])": awbrnVars.paper,
    },
    boxShadow: `inset 0 0 0 1px ${awbrnVars.mark}`,
    fontWeight: 650,
  },
  later: {
    opacity: 0.72,
  },
  laterPaper: {
    color: awbrnVars.textTertiary,
  },
  small: {
    minInlineSize: "9px",
    fontSize: "inherit",
    fontWeight: 750,
    lineHeight: 1,
    textAlign: "end",
  },
  tile: {
    display: { default: null, [NARROW]: "none" },
  },
  smallPaper: {
    color: awbrnVars.textTertiary,
    fontSize: awbrnVars.text11_5,
  },
  art: {
    display: "inline-grid",
    placeItems: "center",
    inlineSize: "16px",
    blockSize: "19px",
    marginBlockStart: `calc(-1 * ${spacingVars["--spacing-1"]})`,
  },
  artLater: {
    opacity: 0.5,
  },
  sprite: {
    position: "relative",
    display: "inline-block",
    overflow: "hidden",
  },
  spriteArt: {
    position: "absolute",
    insetBlockStart: 0,
    insetInlineStart: 0,
  },
  verb: {
    fontStretch: "84%",
    minInlineSize: 0,
    overflow: "hidden",
    textOverflow: "ellipsis",
    whiteSpace: "nowrap",
  },
  moment: {
    display: "inline-flex",
    alignItems: "center",
    gap: spacingVars["--spacing-2"],
    minInlineSize: 0,
  },
  momentNumber: {
    color: awbrnVars.textOnInkSecondary,
    fontSize: awbrnVars.text13,
  },
  days: {
    display: "grid",
    gridTemplateColumns: "1fr 1fr",
    gap: spacingVars["--spacing-2"],
    inlineSize: "100%",
  },
  dayKey: {
    blockSize: "48px",
  },
});
