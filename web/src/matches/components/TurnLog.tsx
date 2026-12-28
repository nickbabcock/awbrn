import { Fragment, memo, useEffect, useRef, useState } from "react";
import { FactionCrest } from "#/components/FactionCrest.tsx";
import { FactionLogo } from "#/components/FactionLogo.tsx";
import { unitSpriteSize, unitSpriteStyle } from "#/components/game_sprites.ts";
import { callName, ownerNames, type MatchArmy } from "#/matches/match_armies.ts";
import { lineUnit, type LineReader } from "#/matches/log_line.ts";
import type { Viewer } from "./transition_summary.ts";
import { Button } from "#/ui/Button.tsx";
import { IconBack, IconNext } from "#/ui/icons.tsx";
import { ModalSheet } from "#/ui/ModalSheet.tsx";
import type { UnitKind } from "#/wasm/awbrn_wasm.js";
import { rowWords, runWords, summaryWords } from "./board_announcements.ts";
import {
  actionDay,
  dayLines,
  logDays,
  logRuns,
  nextOfRun,
  turnLines,
  type DayLine,
  type LogBoundary,
} from "./turn_log.ts";
import { css } from "#styled/css";

/**
 * The turn being read, one line for each action, every one a review target. Live, it is the
 * last turn: on your own turn, every one since yours.
 */
export function TurnLog({
  armies,
  boundaries,
  currentIndex,
  isDisabled = false,
  onSeek,
  sideSlot = null,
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
  /** The army whose side the log stands on. */
  sideSlot?: number | null;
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
    <section aria-label={title} className={css(styles.log)}>
      {army && !isHeaded(armies, lines) && army.entry.playerId !== sideSlot ? (
        <h2 className={css(styles.title)}>
          <ArmyName armies={armies} army={army} />
        </h2>
      ) : null}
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
  const previousDay = at > 0 ? days[at - 1] : undefined;
  const nextDay = at >= 0 && at < days.length - 1 ? days[at + 1] : undefined;

  return (
    <ModalSheet
      footer={
        <span className={css(styles.days)}>
          <Button
            icon={<IconBack />}
            isDisabled={previousDay === undefined}
            label={previousDay === undefined ? "Earlier day" : `Day ${previousDay}`}
            onClick={() => setShownDay(previousDay ?? null)}
            variant="secondary"
            css={styles.dayKey}
          />
          <Button
            endContent={<IconNext />}
            isDisabled={nextDay === undefined}
            label={nextDay === undefined ? "Later day" : `Day ${nextDay}`}
            onClick={() => setShownDay(nextDay ?? null)}
            variant="secondary"
            css={styles.dayKey}
          />
        </span>
      }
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
 * `[sprite] Attacks`. Null at the opening, where nothing has happened yet.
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
  const reader = readerOf(armies, viewer);
  return (
    <span className={css(styles.moment)}>
      <LineArt
        factionCode={army?.entry.displayFactionCode ?? null}
        unit={line.summary ? lineUnit(line.summary) : null}
      />
      <span className={css(styles.verb)}>
        {lineVerb(line, army ? callName(army, armies) : null, reader)}
      </span>
    </span>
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
  const reader = readerOf(armies, viewer);
  const hasHeads = isHeaded(armies, lines);
  return (
    <ol ref={listRef} className={css(styles.list, isPaper && styles.listPaper)}>
      {logRuns(lines).map((run, at, runs) => {
        const line = run[0]!;
        const army = armyFor(armies, line.actingSlot);
        const armyName = army ? callName(army, armies) : null;
        const now = run.findIndex(({ index }) => index === currentIndex);
        const isRun = run.length > 1;
        const does =
          line.summary && isRun ? runWords(line.summary, reader) : lineVerb(line, armyName, reader);
        const verb = line.summary ? does : "Acted";
        const unit = line.summary ? lineUnit(line.summary) : null;
        const isOneKind = run.every(({ summary }) => summary && lineUnit(summary) === unit);
        const row = (
          <LogRow
            factionCode={army?.entry.displayFactionCode ?? null}
            index={nextOfRun(run, currentIndex)}
            isDisabled={isDisabled}
            isLater={line.index > currentIndex}
            isNow={now >= 0}
            isPaper={isPaper}
            key={line.index}
            number={line.number}
            label={
              isRun
                ? `${armyName ? `${armyName}: ` : ""}${verb}, ${run.length} actions`
                : line.summary
                  ? summaryWords(line.summary, armyName, reader)
                  : does
            }
            onSeek={seek}
            unit={isOneKind ? unit : null}
            verb={
              !isRun ? verb : `${verb} ${now < 0 ? `×${run.length}` : `${now + 1}/${run.length}`}`
            }
          />
        );
        if (!hasHeads || runs[at - 1]?.[0]!.actingSlot === line.actingSlot) return row;
        return (
          <Fragment key={line.index}>
            <li className={css(styles.title, styles.head)}>
              {army ? <ArmyName armies={armies} army={army} /> : null}
            </li>
            {row}
          </Fragment>
        );
      })}
    </ol>
  );
}

/** The army a stretch of the log is about. Its crest tells apart two CPUs of one name. */
function ArmyName({ armies, army }: { armies: readonly MatchArmy[]; army: MatchArmy }) {
  return (
    <>
      <FactionLogo factionCode={army.entry.displayFactionCode} isLabelHidden size={16} />
      <span className={css(styles.verb)}>{callName(army, armies)}</span>
    </>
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
        className={css(
          styles.row,
          isPaper && styles.rowPaper,
          isLater && (isPaper ? styles.laterPaper : styles.later),
          isNow && (isPaper ? styles.nowPaper : styles.now),
        )}
      >
        <span className={css(styles.art, isLater && styles.artLater)}>
          <LineArt factionCode={factionCode} unit={unit} />
        </span>
        <span className={css(styles.verb)}>{verb}</span>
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
        <span aria-hidden="true" className={css(styles.sprite)} style={unitSpriteSize(1)}>
          {/* Raw span: an inline atlas crop. */}
          <span style={sprite} className={css(styles.spriteArt)} />
        </span>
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

/** Whether the rows are parted by the army that acted: more than two play, and several acted. */
function isHeaded(armies: readonly MatchArmy[], lines: readonly DayLine[]): boolean {
  return armies.length > 2 && lines.some((line) => line.actingSlot !== lines[0]!.actingSlot);
}

function readerOf(armies: readonly MatchArmy[], viewer: Viewer): LineReader {
  return { viewer, names: ownerNames(armies), isTwoArmies: armies.length === 2 };
}

function armyFor(armies: readonly MatchArmy[], slot: number | null): MatchArmy | null {
  if (slot === null) return null;
  return armies.find((army) => army.entry.playerId === slot) ?? null;
}

const styles = {
  // The log takes what its side has left, and scrolls inside it, so the keys
  // under it stay put.
  log: css.raw({
    display: { base: "flex", _flankSide: "none" },
    flexDirection: "column",
    flexShrink: "1",
    gap: "[3px]",
    minBlockSize: "0",
    marginBlockStart: "auto",
  }),
  title: css.raw({
    display: "flex",
    alignItems: "center",
    flexShrink: "0",
    gap: "[9px]",
    margin: "0",
    fontSize: { base: "13", _flankWide: "16" },
    fontStretch: "100%",
    fontWeight: "800",
    letterSpacing: "0",
    lineHeight: "1.2",
  }),
  head: css.raw({ paddingBlock: "1", paddingInline: "2" }),
  list: css.raw({
    display: "grid",
    gridAutoRows: "max-content",
    alignContent: "start",
    minBlockSize: "0",
    margin: "0",
    padding: "0",
    marginInline: "[-8px]",
    overflowY: "auto",
    scrollbarColor: "currentColor transparent",
    scrollbarWidth: "thin",
    listStyle: "none",
  }),
  // On a phone the day scrolls under the sheet's head and above its day keys.
  listPaper: css.raw({
    gap: "0.5",
    marginInline: "0",
    paddingInline: "2",
    maxBlockSize: "min(56dvh, 520px)",
    paddingBlock: "1.5",
  }),
  row: css.raw({
    display: "grid",
    gridTemplateColumns: "16px minmax(0, 1fr)",
    alignItems: "center",
    gap: "[9px]",
    inlineSize: "100%",
    minBlockSize: { base: "26px", _flankWide: "30px", _coarse: "44px" },
    margin: "0",
    paddingBlock: "0",
    paddingInline: "2",
    borderStyle: "none",
    backgroundColor: {
      base: "transparent",
      _hover: "[color-mix(in srgb, currentColor 14%, transparent)]",
      _active: "[color-mix(in srgb, currentColor 14%, transparent)]",
    },
    color: "inherit",
    fontSize: { base: "13", _flankWide: "15.5" },
    fontWeight: "550",
    textAlign: "start",
    cursor: { base: "pointer", _disabled: "default" },
    transitionProperty: "background-color",
    transitionDuration: { base: "90ms", _reducedMotion: "0s" },
    transitionTimingFunction: "step",
    outlineColor: "mark",
    outlineOffset: "-2px",
    outlineStyle: { base: "none", _focusVisible: "solid" },
    outlineWidth: "2px",
  }),
  rowPaper: css.raw({
    gap: "2.5",
    minBlockSize: { base: "48px", _flankWide: "48px", _coarse: "48px" },
    paddingInline: "2.5",
    backgroundColor: { base: "transparent", _hover: "paper.well", _active: "paper.well" },
    color: "text",
    fontSize: { base: "14.5", _flankWide: "14.5" },
    outlineColor: "mark",
  }),
  now: css.raw({
    backgroundColor: { base: "ink.900", _hover: "ink.900", _active: "ink.900" },
    color: "text",
  }),
  nowPaper: css.raw({
    backgroundColor: { base: "paper", _hover: "paper", _active: "paper" },
    boxShadow: "inset 0 0 0 1px {colors.mark}",
    fontWeight: "650",
  }),
  later: css.raw({ opacity: "0.72" }),
  laterPaper: css.raw({ color: "text.tertiary" }),
  art: css.raw({
    display: "inline-grid",
    placeItems: "center",
    inlineSize: "16px",
    blockSize: "19px",
    marginBlockStart: "[calc(-1 * {spacing.1})]",
  }),
  artLater: css.raw({ opacity: "0.5" }),
  sprite: css.raw({
    position: "relative",
    display: "inline-block",
    overflow: "hidden",
  }),
  spriteArt: css.raw({ position: "absolute", insetBlockStart: "0", insetInlineStart: "0" }),
  verb: css.raw({
    minInlineSize: "0",
    overflow: "hidden",
    textOverflow: "ellipsis",
    whiteSpace: "nowrap",
  }),
  moment: css.raw({ display: "inline-flex", alignItems: "center", gap: "2", minInlineSize: "0" }),
  days: css.raw({
    flexDirection: "column",
    display: "grid",
    gridTemplateColumns: "1fr 1fr",
    gap: "2",
    inlineSize: "100%",
  }),
  dayKey: css.raw({ blockSize: { base: "48px", _coarse: "48px" } }),
};
