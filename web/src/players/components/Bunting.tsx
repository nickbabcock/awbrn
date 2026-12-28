import {
  useEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type PointerEvent,
  type Ref,
} from "react";
import { formatRating, rankedPoolCopy } from "#/matchmaking/ranked_display.ts";
import { Figure } from "#/ui/Figure.tsx";
import {
  markSummary,
  nearestMark,
  type BuntingLayout,
  type BuntingMark,
  type BuntingRow,
  type FlagBand,
} from "../bunting.ts";
import { buntingSizes } from "./buntingSizes.ts";
import { css } from "#styled/css";
import { VisuallyHidden } from "#styled/jsx";

/* The plot's sizes are the design's fixed pixels: `buntingSizes`, and the flag widths here. */

/** Flag widths in px: desktop, then phone, each normal and dense. */
const FLAG_WIDTH = { desktop: [28, 24], phone: [20, 18] } as const;
/** A three-digit place widens its flag so the numeral clears the hoist and the notch. */
const WIDE_EXTRA = { desktop: 4, phone: 3 } as const;
/** Flag length in units of a 22-unit-wide flag: the place band. */
const BAND_LENGTH: Record<FlagBand, number> = { pod: 40, mid: 30, low: 20 };
/** How deep a provisional flag's swallowtail cuts into its length. */
const NOTCH_DEPTH: Record<FlagBand, number> = { pod: 8, mid: 7, low: 5 };

/** The flag outline in its own 22 × length box: pointed when settled, notched when provisional. */
function flagPath(band: FlagBand, isProvisional: boolean): string {
  const length = BAND_LENGTH[band];
  const end = length - 1;
  return isProvisional
    ? `M1 1H21V${end}L11 ${end - NOTCH_DEPTH[band]}L1 ${end}Z`
    : `M1 1H21V${end - 5}L11 ${end}L1 ${end - 5}Z`;
}

/** The rank graphic: a string per pool, a flag at each season's close. */
export function Bunting({ layout }: { layout: BuntingLayout }) {
  const density = layout.isDense ? 1 : 0;
  const isSlack = layout.rows.length > 0 && layout.rows.every((row) => row.isUnrated);
  const isScrolling = layout.scrollWidth > 1;

  return (
    <div className={css(styles.bunting)}>
      <div className={css(styles.track, isScrolling && styles.scroller)}>
        {layout.rows.map((row) => (
          <BuntingRowView
            density={density}
            isScrolling={isScrolling}
            key={row.pool}
            layout={layout}
            row={row}
          />
        ))}
        <div
          aria-hidden="true"
          className={css(styles.axis, isScrolling && styles.scrollColumns)}
          style={{ "--scroll": layout.scrollWidth }}
        >
          <span className={css(styles.axisSpacer, isScrolling && styles.pinned)} />
          <span className={css(styles.axisLabels, isSlack && styles.slackWidth)}>
            {layout.axis.map((label) => (
              <span
                key={label.season}
                className={css(styles.axisLabel, label.isAlternate && styles.notPhone)}
                style={{
                  insetInlineStart: `${label.x}%`,
                  insetBlockStart: 0,
                }}
              >
                S{label.season}
              </span>
            ))}
          </span>
        </div>
      </div>
      {layout.rows.map((row) => (
        <SeasonTable key={row.pool} row={row} />
      ))}
    </div>
  );
}

function BuntingRowView({
  density,
  isScrolling,
  layout,
  row,
}: {
  density: 0 | 1;
  isScrolling: boolean;
  layout: BuntingLayout;
  row: BuntingRow;
}) {
  const poolName = rankedPoolCopy(row.pool).name;
  const [selected, setSelected] = useState<number | null>(null);
  // A mouse hover shows its season but does not announce it.
  const [isHovered, setIsHovered] = useState(false);
  const plotRef = useRef<HTMLElement>(null);
  const selectedRef = useRef<HTMLElement>(null);
  const isStepped = useRef(false);
  const mark = selected === null ? null : (row.marks[selected] ?? null);

  // A key can select a season scrolled out of view; bring it back in.
  useEffect(() => {
    if (!isStepped.current) return;
    isStepped.current = false;
    if (isScrolling) selectedRef.current?.scrollIntoView({ block: "nearest", inline: "center" });
  }, [isScrolling, selected]);

  function pick(event: PointerEvent<HTMLElement>) {
    const box = plotRef.current?.getBoundingClientRect();
    if (!box || box.width === 0 || row.marks.length === 0) return;
    isStepped.current = false;
    setIsHovered(event.type === "pointermove" && event.pointerType === "mouse");
    setSelected(nearestMark(row.marks, ((event.clientX - box.left) / box.width) * 100));
  }

  function step(event: KeyboardEvent<HTMLElement>) {
    const last = row.marks.length - 1;
    const from = selected ?? last;
    const next =
      event.key === "ArrowLeft"
        ? Math.max(0, from - 1)
        : event.key === "ArrowRight"
          ? Math.min(last, from + 1)
          : event.key === "Home"
            ? 0
            : event.key === "End"
              ? last
              : null;
    if (event.key === "Escape") setSelected(null);
    if (next === null) return;
    event.preventDefault();
    isStepped.current = true;
    setIsHovered(false);
    setSelected(next);
  }

  return (
    <div
      className={css(styles.row, isScrolling && styles.scrollColumns)}
      style={{ "--scroll": layout.scrollWidth }}
    >
      <span className={css(styles.head, isScrolling && [styles.pinned, styles.pinnedHead])}>
        <b className={css(styles.pool)}>{poolName}</b>
        <span className={css(styles.stand)}>
          {row.place !== null ? (
            <Figure size="lg">#{row.place}</Figure>
          ) : (
            <span className={css(styles.unranked)}>Unranked</span>
          )}
          {row.rating !== null ? (
            <Figure tone="secondary" css={{ fontSize: "13", lineHeight: "1" }}>
              {formatRating(row.rating, row.isProvisional)}
            </Figure>
          ) : null}
        </span>
      </span>
      <span
        aria-label={`${poolName} by season`}
        onBlur={() => setSelected(null)}
        onFocus={() => {
          setIsHovered(false);
          setSelected((current) => current ?? row.marks.length - 1);
        }}
        onKeyDown={step}
        onPointerDown={(event) => {
          if (event.pointerType !== "mouse") event.currentTarget.setPointerCapture(event.pointerId);
          pick(event);
        }}
        onPointerLeave={(event) => {
          if (event.pointerType === "mouse" && document.activeElement !== event.currentTarget) {
            setSelected(null);
          }
        }}
        onPointerMove={(event) => {
          if (event.pointerType === "mouse" || event.buttons > 0) pick(event);
        }}
        role="group"
        tabIndex={0}
        className={css(
          styles.plot,
          row.isUnrated && styles.plotUnrated,
          isScrolling && styles.plotScrolls,
        )}
      >
        <span ref={plotRef} className={css(styles.inner, row.isUnrated && styles.innerSlack)}>
          {layout.washFrom !== null && !row.isUnrated ? (
            <span className={css(styles.wash)} style={washStart(layout.washFrom, density)} />
          ) : null}
          <svg
            aria-hidden="true"
            preserveAspectRatio="none"
            viewBox="0 0 1000 100"
            className={css(styles.svg)}
          >
            {row.aheadPath ? <path d={row.aheadPath} className={css(styles.ahead)} /> : null}
            <path
              d={row.stringPath}
              className={css(row.isUnrated ? styles.slack : styles.string)}
            />
          </svg>
          <span
            className={css(styles.pin)}
            style={{
              insetInlineStart: `${row.pin.x}%`,
              insetBlockStart: `${row.pin.y}%`,
            }}
          />
          {row.peak ? (
            <span
              className={css(styles.peak)}
              style={{
                insetInlineStart: `${row.peak.x}%`,
                insetBlockStart: `${row.peak.y}%`,
              }}
            >
              {/* Its own season's chip says the season; the figure would sit under it. */}
              {mark?.season !== row.peak.season ? (
                <span className={css(styles.peakFigure)}>{row.peak.rating}</span>
              ) : null}
            </span>
          ) : null}
          {row.marks.map((entry, index) => (
            <Mark
              density={density}
              isSelected={index === selected}
              key={entry.season}
              mark={entry}
              markRef={index === selected ? selectedRef : undefined}
            />
          ))}
          {mark ? <SeasonChip mark={mark} /> : null}
        </span>
        <VisuallyHidden aria-live="polite">
          {mark && !isHovered ? `Season ${mark.season}: ${markSummary(mark, formatRating)}` : ""}
        </VisuallyHidden>
      </span>
    </div>
  );
}

function Mark({
  density,
  isSelected,
  mark,
  markRef,
}: {
  density: 0 | 1;
  isSelected: boolean;
  mark: BuntingMark;
  markRef?: Ref<HTMLElement>;
}) {
  if (mark.kind === "hook") {
    return (
      <span
        ref={markRef}
        className={css(styles.hook, isSelected && styles.selected)}
        style={{
          insetInlineStart: `${mark.x}%`,
          insetBlockStart: `${mark.y}%`,
        }}
      />
    );
  }

  const isWide = mark.place !== null && mark.place >= 100;
  const desktop = FLAG_WIDTH.desktop[density] + (isWide ? WIDE_EXTRA.desktop : 0);
  const phone = FLAG_WIDTH.phone[density] + (isWide ? WIDE_EXTRA.phone : 0);
  const length = BAND_LENGTH[mark.band];
  // The numeral box, in flag units: under the hoist, clear of a swallowtail's notch.
  const numeralTop = mark.isProvisional ? 2.5 : 3;
  const numeralHeight = mark.isProvisional
    ? Math.min(13, length - 1 - NOTCH_DEPTH[mark.band] - numeralTop)
    : 14;
  const tone = mark.kind === "unraised" ? "unraised" : mark.isGold ? "gold" : mark.band;

  return (
    <span
      ref={markRef}
      className={css(
        styles.flag,
        styles.flagSize,
        mark.isOpen && styles.batten,
        isSelected && styles.selected,
      )}
      style={{
        insetInlineStart: `${mark.x}%`,
        insetBlockStart: `${mark.y}%`,
        "--desktop": desktop,
        "--phone": phone,
        "--ratio": length / 22,
      }}
    >
      <svg aria-hidden="true" viewBox={`0 0 22 ${length}`} className={css(styles.flagSvg)}>
        <path d={flagPath(mark.band, mark.isProvisional)} className={css(fills[tone])} />
      </svg>
      {mark.kind === "flag" ? (
        <span
          className={css(
            styles.numeral,
            numerals[tone],
            styles.numeralBox,
            density === 1 && styles.numeralDense,
            isWide && styles.numeralWide,
          )}
          style={{
            "--desktop-top": (desktop * numeralTop) / 22,
            "--phone-top": (phone * numeralTop) / 22,
            "--desktop": (desktop * numeralHeight) / 22,
            "--phone": (phone * numeralHeight) / 22,
          }}
        >
          {mark.place}
        </span>
      ) : null}
    </span>
  );
}

/** The selected season, floating above the plot; it holds to the plot's edge near either end. */
function SeasonChip({ mark }: { mark: BuntingMark }) {
  const anchor = mark.x < 28 ? styles.chipStart : mark.x > 72 ? styles.chipEnd : styles.chipCenter;
  return (
    <span
      aria-hidden="true"
      className={css(styles.chip, anchor)}
      style={{
        insetInlineStart: `${mark.x}%`,
        insetBlockStart: 0,
      }}
    >
      <span className={css(styles.chipSeason)}>Season {mark.season}</span>
      <Figure css={styles.chipFigures}>{markSummary(mark, formatRating)}</Figure>
    </span>
  );
}

/** What the plot draws, as a table for a screen reader. */
function SeasonTable({ row }: { row: BuntingRow }) {
  return (
    <VisuallyHidden>
      <table>
        <caption>{rankedPoolCopy(row.pool).name}</caption>
        <thead>
          <tr>
            <th scope="col">Season</th>
            <th scope="col">Place</th>
            <th scope="col">Rating</th>
            <th scope="col">Games</th>
          </tr>
        </thead>
        <tbody>
          {row.marks.map((mark) => (
            <tr key={mark.season}>
              <th scope="row">
                Season {mark.season}
                {mark.isOpen ? " (now)" : ""}
              </th>
              <td>
                {mark.place !== null ? `#${mark.place}` : mark.games > 0 ? "No place" : "No games"}
              </td>
              <td>{mark.rating !== null ? formatRating(mark.rating, mark.isProvisional) : ""}</td>
              <td>{mark.games}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </VisuallyHidden>
  );
}

/** The open season's wash starts just past the last closed season's flag. */
function washStart(x: number, density: 0 | 1) {
  return {
    "--desktop": `calc(${x}% + ${FLAG_WIDTH.desktop[density] / 2 + 4}px)`,
    "--phone": `calc(${x}% + ${FLAG_WIDTH.phone[density] / 2 + 4}px)`,
  };
}

const styles = {
  bunting: css.raw({
    flexDirection: "column",
    gap: "0",
    display: "grid",
    paddingBlockEnd: { base: "3.5", _phone: "3" },
    paddingInline: { base: "5", _phone: "4" },
  }),
  track: css.raw({ display: "grid" }),
  // Past twelve seasons the rows scroll together under their pinned heads. A
  // right-to-left scroller opens at its end, on the current season, before
  // any script runs; the rows in it read left to right (`scrollColumns`).
  scroller: css.raw({
    direction: "rtl",
    overflowX: "auto",
    overflowY: "hidden",
    containerType: "inline-size",
    paddingBlockStart: `[${buntingSizes.chipRoom}]`,
    marginBlockStart: `[calc(-1 * ${buntingSizes.chipRoom})]`,
  }),
  /** `width`: the plot over the width in view (`BuntingLayout.scrollWidth`). */
  scrollColumns: css.raw({
    direction: "ltr",
    gridTemplateColumns: {
      base: `${buntingSizes.headWidth} calc((100cqi - ${buntingSizes.headWidth} - {spacing.4}) * var(--scroll))`,
      _phone: "calc(100cqi * var(--scroll))",
    },
  }),
  // Pinned at the start; on a desktop it also covers the gap beside it.
  pinned: css.raw({
    position: "sticky",
    insetInlineStart: "0",
    zIndex: "3",
    alignSelf: "stretch",
    marginInlineEnd: { base: "[calc(-1 * {spacing.4})]", _phone: "0" },
    paddingInlineEnd: { base: "4", _phone: "0" },
    backgroundColor: "sheet",
  }),
  // A phone's head holds the width in view, so its figure stays at the right.
  pinnedHead: css.raw({ alignContent: "center", inlineSize: { _phone: "100cqi" } }),
  row: css.raw({
    flexDirection: "column",
    display: "grid",
    gridTemplateColumns: {
      base: `${buntingSizes.headWidth} minmax(0, 1fr)`,
      _phone: "minmax(0, 1fr)",
    },
    alignItems: "center",
    gap: { base: "4", _phone: "1" },
    paddingBlock: { base: "2", _phone: "[{spacing.2} {spacing.1}]" },
    borderBlockStartColor: "rule",
    borderBlockStartStyle: "solid",
    borderBlockStartWidth: "1px",
  }),
  head: css.raw({
    display: { base: "grid", _phone: "flex" },
    alignItems: "baseline",
    justifyContent: "space-between",
    gap: { base: "1.5", _phone: "3" },
    minInlineSize: "0",
  }),
  pool: css.raw({ fontSize: "15", fontWeight: "700", lineHeight: "1.2" }),
  stand: css.raw({ display: "flex", alignItems: "baseline", gap: "2", whiteSpace: "nowrap" }),
  rating: css.raw({ fontSize: "13", lineHeight: "1" }),
  unranked: css.raw({ fontSize: "15", fontWeight: "650" }),
  plot: css.raw({
    flexDirection: "column",
    position: "relative",
    display: "block",
    blockSize: { base: buntingSizes.plotHeight, _phone: buntingSizes.plotHeightPhone },
    // A sideways drag picks seasons; an upward one still scrolls the page.
    touchAction: "pan-y",
    outlineColor: "mark",
    outlineOffset: "2px",
    outlineStyle: { base: "none", _focusVisible: "solid" },
    outlineWidth: "2px",
  }),
  // A sideways drag scrolls a plot too long to show whole; a tap still picks.
  plotScrolls: css.raw({ touchAction: "[pan-x pan-y]" }),
  plotUnrated: css.raw({
    blockSize: { base: buntingSizes.unratedHeight, _phone: buntingSizes.unratedHeightPhone },
  }),
  inner: css.raw({
    display: "flex",
    flexDirection: "column",
    position: "absolute",
    insetBlock: "0",
    insetInline: { base: buntingSizes.plotInset, _phone: buntingSizes.plotInsetPhone },
  }),
  // A slack string hangs 1.5 seasons wide: beside the head on a desktop, at
  // the right under the head's figure on a phone.
  innerSlack: css.raw({
    insetInlineStart: { base: buntingSizes.plotInset, _phone: "auto" },
    insetInlineEnd: { base: "auto", _phone: buntingSizes.plotInsetPhone },
    inlineSize: {
      base: `min(calc(100% - 2 * ${buntingSizes.plotInset}), ${buntingSizes.unratedWidth})`,
      _phone: `min(calc(100% - 2 * ${buntingSizes.plotInsetPhone}), ${buntingSizes.unratedWidth})`,
    },
  }),
  wash: css.raw({
    display: "flex",
    flexDirection: "column",
    position: "absolute",
    insetBlock: buntingSizes.washInset,
    insetInlineStart: { base: "var(--desktop)", _phone: "var(--phone)" },
    insetInlineEnd: {
      base: `calc(-1 * ${buntingSizes.plotInset})`,
      _phone: `calc(-1 * ${buntingSizes.plotInsetPhone})`,
    },
    backgroundColor: "paper.well",
  }),
  svg: css.raw({
    position: "absolute",
    inset: "0",
    inlineSize: "100%",
    blockSize: "100%",
    overflow: "visible",
  }),
  string: css.raw({
    fill: "[none]",
    stroke: "ink.300",
    strokeWidth: "1.5",
    strokeLinejoin: "round",
    strokeLinecap: "round",
    vectorEffect: "non-scaling-stroke",
  }),
  ahead: css.raw({
    fill: "[none]",
    stroke: "ink.300",
    strokeWidth: "1.5",
    strokeDasharray: "1 4",
    strokeLinecap: "round",
    vectorEffect: "non-scaling-stroke",
  }),
  slack: css.raw({
    fill: "[none]",
    stroke: "ink.300",
    strokeWidth: "1.5",
    strokeDasharray: "3 3",
    vectorEffect: "non-scaling-stroke",
  }),

  // The first rating, filled, so it never reads as the empty no-games hook.
  pin: css.raw({
    display: "flex",
    flexDirection: "column",
    position: "absolute",
    inlineSize: buntingSizes.mark,
    blockSize: buntingSizes.mark,
    borderRadius: "50%",
    backgroundColor: "ink.600",
    transform: "translate(-50%, -50%)",
  }),
  peak: css.raw({
    flexDirection: "column",
    position: "absolute",
    zIndex: "1",
    display: { base: "block", _phone: "none" },
    _before: {
      content: '""',
      position: "absolute",
      insetInlineStart: `calc(${buntingSizes.mark} / -2)`,
      insetBlockEnd: buntingSizes.caretGap,
      inlineSize: buntingSizes.mark,
      blockSize: buntingSizes.caretHeight,
      backgroundColor: "mark",
      clipPath: "polygon(0 0, 100% 0, 50% 100%)",
    },
  }),
  peakFigure: css.raw({
    textStyle: "figure",
    display: "flex",
    flexDirection: "column",
    position: "absolute",
    insetInlineStart: "0",
    insetBlockEnd: buntingSizes.peakFigureLift,
    transform: "translateX(-50%)",
    color: "text.tertiary",
    fontSize: "11",
    fontWeight: "450",
    lineHeight: "1",
  }),
  hook: css.raw({
    display: "flex",
    flexDirection: "column",
    position: "absolute",
    inlineSize: buntingSizes.mark,
    blockSize: buntingSizes.mark,
    borderRadius: "50%",
    backgroundColor: "sheet",
    boxShadow: `inset 0 0 0 ${buntingSizes.stroke} {colors.ink.600}`,
    transform: `translate(-50%, ${buntingSizes.batten})`,
    _before: {
      content: '""',
      position: "absolute",
      insetInlineStart: `calc((${buntingSizes.mark} - ${buntingSizes.stroke}) / 2)`,
      insetBlockStart: `calc(-1 * ${buntingSizes.batten})`,
      inlineSize: buntingSizes.stroke,
      blockSize: buntingSizes.batten,
      backgroundColor: "ink.600",
    },
  }),
  flag: css.raw({
    display: "flex",
    flexDirection: "column",
    position: "absolute",
    transform: `translate(-50%, calc(-1 * ${buntingSizes.flagLift}))`,
  }),
  flagSize: css.raw({
    inlineSize: { base: "[calc(var(--desktop) * 1px)]", _phone: "[calc(var(--phone) * 1px)]" },
    blockSize: {
      base: "[calc(var(--desktop) * var(--ratio) * 1px)]",
      _phone: "[calc(var(--phone) * var(--ratio) * 1px)]",
    },
  }),
  flagSvg: css.raw({
    display: "block",
    inlineSize: "100%",
    blockSize: "100%",
    overflow: "visible",
  }),
  // The open season's flag still flies: a blue batten across its hoist.
  batten: css.raw({
    _before: {
      content: '""',
      position: "absolute",
      zIndex: "1",
      insetInline: `calc(-1 * ${buntingSizes.battenOverhang})`,
      insetBlockStart: `calc(-1 * ${buntingSizes.flagLift})`,
      blockSize: buntingSizes.batten,
      borderRadius: `calc(${buntingSizes.batten} / 2)`,
      backgroundColor: "mark",
    },
  }),
  selected: css.raw({
    outlineColor: "mark",
    outlineOffset: buntingSizes.selectedOffset,
    outlineStyle: "solid",
    outlineWidth: "2px",
  }),
  numeral: css.raw({
    flexDirection: "column",
    position: "absolute",
    insetInline: `calc(-1 * ${buntingSizes.numeralBleed})`,
    display: "grid",
    placeItems: "center",
    fontSize: "14",
    fontStretch: "62%",
    fontVariantNumeric: "tabular-nums",
    fontWeight: "850",
    lineHeight: "1",
  }),
  numeralBox: css.raw({
    insetBlockStart: {
      base: "[calc(var(--desktop-top) * 1px)]",
      _phone: "[calc(var(--phone-top) * 1px)]",
    },
    blockSize: { base: "[calc(var(--desktop) * 1px)]", _phone: "[calc(var(--phone) * 1px)]" },
  }),
  numeralDense: css.raw({ fontSize: { base: "14", _phone: "13" } }),
  numeralWide: css.raw({ fontSize: { base: "11", _phone: "11" } }),
  chip: css.raw({
    flexDirection: "column",
    position: "absolute",
    zIndex: "2",
    display: "inline-grid",
    gap: `[${buntingSizes.chipGap}]`,
    paddingBlock: "2",
    paddingInline: "2.5",
    backgroundColor: "ink.900",
    boxShadow: "inset 0 0 0 1px {colors.rule.strong}",
    color: "text",
    whiteSpace: "nowrap",
    pointerEvents: "none",
  }),
  chipCenter: css.raw({ transform: `translate(-50%, calc(-100% - ${buntingSizes.chipLift}))` }),
  chipStart: css.raw({
    transform: `translate(calc(-1 * ${buntingSizes.chipEdge}), calc(-100% - ${buntingSizes.chipLift}))`,
  }),
  chipEnd: css.raw({
    transform: `translate(calc(-100% + ${buntingSizes.chipEdge}), calc(-100% - ${buntingSizes.chipLift}))`,
  }),
  chipSeason: css.raw({ fontSize: "13", fontWeight: "650" }),
  chipFigures: css.raw({ color: "text.secondary", fontSize: "12", fontWeight: "400" }),
  axis: css.raw({
    flexDirection: "column",
    display: "grid",
    gridTemplateColumns: {
      base: `${buntingSizes.headWidth} minmax(0, 1fr)`,
      _phone: "minmax(0, 1fr)",
    },
    gap: "4",
    paddingBlockStart: "2",
    borderBlockStartColor: "rule",
    borderBlockStartStyle: "solid",
    borderBlockStartWidth: "1px",
  }),
  axisSpacer: css.raw({ flexDirection: "column", display: { base: "block", _phone: "none" } }),
  axisLabels: css.raw({
    flexDirection: "column",
    position: "relative",
    display: "block",
    blockSize: buntingSizes.axisHeight,
    marginInline: {
      base: `[${buntingSizes.plotInset}]`,
      _phone: `[${buntingSizes.plotInsetPhone}]`,
    },
  }),
  slackWidth: css.raw({
    maxInlineSize: buntingSizes.unratedWidth,
    marginInlineStart: { base: `[${buntingSizes.plotInset}]`, _phone: "auto" },
  }),
  axisLabel: css.raw({
    textStyle: "figure",
    display: "flex",
    flexDirection: "column",
    position: "absolute",
    transform: "translateX(-50%)",
    color: "text.tertiary",
    fontSize: "11",
    lineHeight: "1",
  }),
  notPhone: css.raw({ display: { base: "flex", _phone: "none" } }),
};

const fills = {
  pod: css.raw({ fill: "mark" }),
  gold: css.raw({ fill: "gold" }),
  mid: css.raw({ fill: "ink.300" }),
  low: css.raw({
    fill: "ink.200",
    stroke: "ink.600",
    strokeWidth: "1.5",
    vectorEffect: "non-scaling-stroke",
  }),
  unraised: css.raw({
    fill: "sheet",
    stroke: "ink.300",
    strokeWidth: "1.5",
    strokeDasharray: "3 2",
    vectorEffect: "non-scaling-stroke",
  }),
};

const numerals = {
  pod: css.raw({ color: "mark.on" }),
  gold: css.raw({ color: "ink.950" }),
  mid: css.raw({ color: "ink.950" }),
  low: css.raw({ color: "ink.800" }),
  unraised: css.raw({}),
};
