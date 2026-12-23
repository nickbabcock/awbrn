import { Text } from "@astryxdesign/core/Text";
import { HStack, Stack } from "@astryxdesign/core/Stack";
import { Icon } from "@astryxdesign/core/Icon";
import {
  borderVars,
  focusVars,
  radiusVars,
  spacingVars,
} from "@astryxdesign/core/theme/tokens.stylex";
import * as stylex from "@stylexjs/stylex";
import { memo, useEffect, useRef, useState } from "react";
import { FactionCrest } from "#/components/FactionCrest.tsx";
import { unitSpriteSize, unitSpriteStyle } from "#/components/game_sprites.ts";
import { callName, ownerNames, type MatchArmy } from "#/matches/match_armies.ts";
import { lineUnit, type LineReader } from "#/matches/log_line.ts";
import type { Viewer } from "./transition_summary.ts";
import { awbrnVars } from "#/themes/awbrnTokens.stylex.ts";
import { Button } from "#/ui/Button.tsx";
import { figureStyles } from "#/ui/Figure.tsx";
import { IconBack, IconNext } from "#/ui/icons.tsx";
import { ModalSheet } from "#/ui/ModalSheet.tsx";
import { pageLayout } from "#/ui/pageLayout.stylex.ts";
import type { UnitKind } from "#/wasm/awbrn_wasm.js";
import { lineWords, rowWords, summaryWords } from "./board_announcements.ts";
import { actionDay, dayLines, logDays, type DayLine, type LogBoundary } from "./turn_log.ts";

/**
 * The turn log: the day's actions, one line each (number, sprite, verb,
 * coordinates), the moment being read lifted and the ones after it dimmed.
 * Every line is a review target. No head: the rail names the day elsewhere.
 */
export function TurnLog({
  armies,
  boundaries,
  currentIndex,
  isDisabled = false,
  onSeek,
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
}) {
  const day = actionDay(boundaries, currentIndex);
  if (day === null) return null;
  const lines = dayLines(boundaries, day);
  if (lines.length === 0) return null;

  return (
    <section aria-label={`Day ${day}`} {...stylex.props(styles.log)}>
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

  // The lifted line stays in view as the reading moves through the day, and
  // as the list is given more or less room. The list scrolls, not the column
  // it stands in: `scrollIntoView` would scroll both, and take the army above
  // it out of view with each line. What counts as in view is the part of the
  // list the column shows. The rail is laid out to fit, so the column scrolls
  // only where it cannot; there, while the column shows less than a line of
  // the list, it moves just far enough to bring the list's foot into view,
  // until the player scrolls it themselves.
  const isColumnHeld = useRef(false);
  // How many times the log has moved the column itself, so a scroll the
  // player's key did is told from one the log did meanwhile.
  const columnMoves = useRef(0);
  useEffect(() => {
    const column = listRef.current ? scrollingAncestor(listRef.current) : null;
    if (!column) return;
    const hold = () => (isColumnHeld.current = true);
    // A press on the column itself is on its scrollbar; one on a line is a seek.
    const onPress = (event: PointerEvent) => {
      if (event.target === column) hold();
    };
    // Only a key that scrolls the column holds it: Space presses a key, and
    // the locator takes its arrows. A key's scroll starts on a later frame,
    // and may ease, so it is looked for two frames on.
    const onKey = (event: KeyboardEvent) => {
      if (!SCROLL_KEYS.has(event.key) || event.defaultPrevented) return;
      if (listRef.current?.contains(event.target as Node)) return;
      const from = column.scrollTop;
      const moves = columnMoves.current;
      requestAnimationFrame(() =>
        requestAnimationFrame(() => {
          if (column.scrollTop !== from && columnMoves.current === moves) hold();
        }),
      );
    };
    column.addEventListener("wheel", hold, { passive: true });
    column.addEventListener("touchmove", hold, { passive: true });
    column.addEventListener("pointerdown", onPress);
    column.addEventListener("keydown", onKey);
    return () => {
      column.removeEventListener("wheel", hold);
      column.removeEventListener("touchmove", hold);
      column.removeEventListener("pointerdown", onPress);
      column.removeEventListener("keydown", onKey);
    };
  }, []);
  useEffect(() => {
    const list = listRef.current;
    if (!list) return;
    const keep = () => {
      if (keepLiftedInView(list, !isColumnHeld.current)) columnMoves.current += 1;
    };
    keep();
    // Once more when the page has drawn round the list and its type has
    // loaded, which can move the list without resizing it.
    let frame = requestAnimationFrame(() => {
      frame = requestAnimationFrame(keep);
    });
    let isGone = false;
    void document.fonts.ready.then(() => {
      if (!isGone) keep();
    });
    const observer = new ResizeObserver(keep);
    observer.observe(list);
    return () => {
      isGone = true;
      cancelAnimationFrame(frame);
      observer.disconnect();
    };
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
            verb={verb}
          />
        );
      })}
    </ol>
  );
}

/** Keys that scroll whatever holds the keyboard. */
const SCROLL_KEYS = new Set(["ArrowUp", "ArrowDown", "PageUp", "PageDown", "Home", "End", " "]);

/**
 * Scroll the list so its lifted line is in view, and the column, if it must
 * and may. Says whether it moved the column.
 */
function keepLiftedInView(list: HTMLElement, mayMoveColumn: boolean): boolean {
  const row = list.querySelector<HTMLElement>('[aria-current="step"]');
  if (!row) return false;
  let shown = shownPart(list);
  let hasMovedColumn = false;
  if (mayMoveColumn && shown.bottom - shown.top < row.offsetHeight) {
    hasMovedColumn = revealFoot(list);
    shown = shownPart(list);
  }
  const place = row.getBoundingClientRect();
  const delta =
    place.top < shown.top
      ? place.top - shown.top
      : place.bottom > shown.bottom
        ? Math.min(place.bottom - shown.bottom, place.top - shown.top)
        : 0;
  if (delta !== 0) list.scrollTop += delta;
  return hasMovedColumn;
}

/** The part of `element` its scrolling ancestors and the window leave in view. */
function shownPart(element: HTMLElement): { top: number; bottom: number } {
  const own = element.getBoundingClientRect();
  let top = own.top;
  let bottom = Math.min(own.bottom, window.innerHeight);
  for (let at = element.parentElement; at; at = at.parentElement) {
    if (getComputedStyle(at).overflowY === "visible") continue;
    const clip = at.getBoundingClientRect();
    top = Math.max(top, clip.top);
    bottom = Math.min(bottom, clip.bottom);
  }
  return { top, bottom };
}

/**
 * Scroll the nearest scrolling ancestor of `element` just far enough to bring
 * its foot into view, or as far as it goes. Says whether it scrolled.
 *
 * It does not go farther than the column is tall: on a phone held sideways
 * that would open the rail on the log, with your funds and power above it.
 */
function revealFoot(element: HTMLElement): boolean {
  const column = scrollingAncestor(element);
  if (!column || column.scrollHeight <= column.clientHeight) return false;
  const fold = Math.min(column.getBoundingClientRect().bottom, window.innerHeight);
  const below = element.getBoundingClientRect().bottom - fold;
  if (below <= 0 || below > column.clientHeight) return false;
  const from = column.scrollTop;
  column.scrollTop += Math.ceil(below);
  return column.scrollTop !== from;
}

/** The nearest ancestor of `element` that scrolls its content. */
function scrollingAncestor(element: HTMLElement): HTMLElement | null {
  for (let at = element.parentElement; at; at = at.parentElement) {
    const overflow = getComputedStyle(at).overflowY;
    if (overflow === "auto" || overflow === "scroll") return at;
  }
  return null;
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
          xstyle={[figureStyles.figure, styles.small, isPaper && styles.smallPaper]}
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

function armyFor(armies: readonly MatchArmy[], slot: number | null): MatchArmy | null {
  if (slot === null) return null;
  return armies.find((army) => army.entry.playerId === slot) ?? null;
}

const styles = stylex.create({
  // The log takes what the rail has left under the armies and scrolls inside
  // it, so the rail foot stays put. Its floor is about a line, so the rail
  // beside a short laptop's board scrolls as little as it can; where it must
  // scroll, the list brings its foot into view (`revealFoot`).
  log: {
    display: "flex",
    flexDirection: "column",
    flexBasis: 0,
    flexGrow: 1,
    flexShrink: 0,
    minBlockSize: "56px",
    paddingBlockStart: awbrnVars.spacing2_5,
    borderBlockEndColor: awbrnVars.ink800,
    borderBlockEndStyle: "solid",
    borderBlockEndWidth: borderVars["--border-width"],
  },
  list: {
    display: "grid",
    alignContent: "start",
    gap: spacingVars["--spacing-0-5"],
    minBlockSize: 0,
    margin: 0,
    paddingBlock: `0 ${spacingVars["--spacing-2"]}`,
    paddingInline: spacingVars["--spacing-2"],
    overflowY: "auto",
    listStyle: "none",
  },
  // On a phone the day scrolls under the sheet's head and above its day keys.
  listPaper: {
    maxBlockSize: "min(56dvh, 520px)",
    paddingBlock: spacingVars["--spacing-1-5"],
  },
  row: {
    display: "grid",
    gridTemplateColumns: "22px 16px minmax(0, 1fr) auto",
    alignItems: "center",
    gap: spacingVars["--spacing-2"],
    inlineSize: "100%",
    minBlockSize: {
      default: "36px",
      [pageLayout.coarseMedia]: "44px",
    },
    margin: 0,
    paddingBlock: spacingVars["--spacing-1"],
    paddingInline: spacingVars["--spacing-2"],
    borderStyle: "none",
    borderRadius: radiusVars["--radius-inner"],
    backgroundColor: {
      default: "transparent",
      ":hover:not([aria-disabled='true'])": {
        default: null,
        [pageLayout.hoverMedia]: awbrnVars.ink850,
      },
      ":active:not([aria-disabled='true'])": awbrnVars.ink850,
    },
    color: awbrnVars.textOnInk,
    fontFamily: "inherit",
    fontSize: awbrnVars.text13_5,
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
    backgroundColor: {
      default: awbrnVars.ink800,
      ":hover:not([aria-disabled='true'])": {
        default: null,
        [pageLayout.hoverMedia]: awbrnVars.ink800,
      },
      ":active:not([aria-disabled='true'])": awbrnVars.ink800,
    },
    boxShadow: `inset 0 0 0 1px ${awbrnVars.ink600}`,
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
    color: awbrnVars.textOnInkSecondary,
  },
  laterPaper: {
    color: awbrnVars.textTertiary,
  },
  small: {
    color: awbrnVars.textOnInkSecondary,
    fontSize: awbrnVars.text11_5,
    fontWeight: 500,
    lineHeight: 1,
    textAlign: "end",
  },
  smallPaper: {
    color: awbrnVars.textTertiary,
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
