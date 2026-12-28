import { memo, useEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { scriptFocusOptions } from "#/canvas_courier/input_modality.ts";
import { matchLayout } from "#/matches/components/matchLayout.ts";
import { REVIEW_BAR } from "#/matches/components/dock_settle.ts";
import { useTipQuiet } from "#/components/tip_quiet.ts";
import { quietKey } from "#/ui/quietKey.ts";
import { Button } from "#/ui/Button.tsx";
import {
  IconBack,
  IconFirst,
  IconLast,
  IconNext,
  IconPause,
  IconStart,
  IconTurnBack,
  IconTurnNext,
} from "#/ui/icons.tsx";
import { REPLAY_SPEEDS } from "#/engine/game_runner.ts";
import type { ReplaySpeed } from "#/wasm/awbrn_wasm.js";
import { Tooltip } from "#/ui/Tooltip.tsx";
import { css } from "#styled/css";
import type { SystemStyleObject } from "#styled/types";

/** An archive playing itself, and how fast. */
export interface PlaybackModel {
  isPlaying: boolean;
  speed: ReplaySpeed;
  /** Nothing is left to play at the end. */
  canPlay: boolean;
  onTogglePlay: () => void;
  onSpeed: (speed: ReplaySpeed) => void;
}

/** Walking a game by actions or by turns, and the scrubber along it. */
export interface ReviewModel {
  /**
   * How far into the game the viewer is standing, or null when the game has
   * not said yet. A live match only counts its actions once somebody asks.
   */
  position: { index: number; total: number } | null;
  isAtLatest: boolean;
  canStepBack: boolean;
  canStepForward: boolean;
  canStepTurnBack: boolean;
  canStepTurnForward: boolean;
  /** True while the game is answering; the keys stay live, each press newest wins. */
  isBusy: boolean;
  /** True while there is nothing to read with: no connection, or no board. */
  isOffline?: boolean;
  onSeekStart: () => void;
  onStep: (delta: number) => void;
  onTurnStep: (delta: number) => void;
  onSeekLatest: () => void;
  /**
   * Jump to one moment; absent until the game has said how long it is. A
   * dragged scrubber calls this as the thumb moves, so the host keeps only
   * the newest of these in flight.
   */
  onSeek?: (index: number) => void;
  /** The scrubber was let go at this moment, after every move was asked for. */
  onSeekRelease?: (index: number) => void;
  /** True while seeks the scrubber asked for are still on their way to the board. */
  isSeeking: boolean;
  /** Where each day begins, as action indexes. */
  dayStarts?: number[];
  /** A live match's way back to live, the last key of the row; absent for an archive. */
  exit?: LiveExit;
  /** An archive can play itself; a live match cannot. */
  playback?: PlaybackModel;
}

/** A live match's review, which always has its way back. */
export type LiveReviewModel = ReviewModel & { exit: LiveExit };

/** The way back to live, as the keys show it. */
export interface LiveExit {
  /** The viewer's turn came while they read: the key says so. */
  isYourTurn: boolean;
  /** Back to the match as it stands; the board takes the keyboard. */
  onExit: () => void;
}

/** The speed after `speed`, back to the slowest after the fastest. */
function nextSpeed(speed: ReplaySpeed): ReplaySpeed {
  return REPLAY_SPEEDS[(REPLAY_SPEEDS.indexOf(speed) + 1) % REPLAY_SPEEDS.length] ?? speed;
}

/** Play or pause the archive. */
function PlayKey({ playback, size }: { playback: PlaybackModel; size: "foot" | "dock" }) {
  return (
    <StepKey
      icon={playback.isPlaying ? IconPause : IconStart}
      isDisabled={!playback.isPlaying && !playback.canPlay}
      label={playback.isPlaying ? "Pause" : "Play"}
      onPress={playback.onTogglePlay}
      size={size}
    />
  );
}

/** How fast the archive's moves go; each press goes one speed faster, round. */
function SpeedKey({ playback, size }: { playback: PlaybackModel; size: "foot" | "phone" }) {
  const next = nextSpeed(playback.speed);
  return (
    <Button
      aria-label={`Speed ${playback.speed}×, change to ${next}×`}
      label={`${playback.speed}×`}
      onClick={() => playback.onSpeed(next)}
      tooltip="Speed"
      variant="secondary"
      // As tall as the step keys beside it; on a phone, as a finger needs.
      css={css.raw(styles.speedKey, size === "foot" ? styles.footHeight : styles.keyHeight)}
    />
  );
}

type Draft = { value: number; isDragging: boolean } | null;

/**
 * Where the scrubber's thumb is held instead of on the board's position:
 * under the pointer while it is dragged, and where it was let go until the
 * seeks it asked for stop. A seek that fails or is dropped ends the hold too,
 * so the thumb falls back to the board.
 */
function useScrubDraft(review: ReviewModel) {
  const [draft, setDraft] = useState<Draft>(null);
  // Let go and caught up with: a later move through the game is not this
  // drag's, so the thumb must not jump back to where it was let go.
  if (draft !== null && !draft.isDragging && !review.isSeeking) setDraft(null);
  const held = draft !== null && (draft.isDragging || review.isSeeking) ? draft.value : null;
  return { held, isDragging: draft?.isDragging ?? false, setDraft };
}

/** A range input over a track with a tick for each day. */
function Scrubber({
  review,
  scrub: { held, isDragging, setDraft },
  size = "desktop",
}: {
  review: ReviewModel;
  scrub: ReturnType<typeof useScrubDraft>;
  size?: "desktop" | "phone";
}) {
  const total = review.position?.total ?? 0;
  const index = review.isAtLatest ? total : (review.position?.index ?? total);
  const shown = held ?? index;
  const percent = total === 0 ? 100 : (shown / total) * 100;
  const isLive = review.onSeek === undefined || total === 0;
  // The board follows the thumb, catching up as fast as the host answers.
  const move = (value: number) => {
    setDraft({ value, isDragging: true });
    review.onSeek?.(value);
  };
  const release = () => {
    if (!isDragging || held === null) return;
    setDraft({ value: held, isDragging: false });
    review.onSeekRelease?.(held);
  };

  return (
    <span className={css(styles.scrub, size === "phone" && styles.scrubPhone)}>
      <span aria-hidden="true" className={css(styles.track)}>
        <i className={css(styles.played)} style={{ inlineSize: `${percent}%` }} />
        {total === 0 ? null : <DayTicks starts={review.dayStarts} total={total} />}
      </span>
      <input
        aria-label="Moment of the match"
        aria-valuetext={
          !review.isAtLatest || held !== null
            ? `${shown} of ${total}`
            : review.exit
              ? "Live"
              : "End"
        }
        disabled={isLive}
        max={Math.max(total, 1)}
        min={0}
        onBlur={release}
        onChange={(event) => move(Number(event.currentTarget.value))}
        onKeyUp={release}
        onPointerUp={release}
        step={1}
        type="range"
        value={total === 0 ? 1 : shown}
        className={css(styles.range)}
      />
    </span>
  );
}

/** A tick where each day begins, kept while the thumb is dragged over them. */
const DayTicks = memo(function DayTicks({
  starts = [],
  total,
}: {
  starts?: number[];
  total: number;
}) {
  return starts.map((start) => (
    <s
      key={start}
      className={css(styles.tick)}
      style={{ insetInlineStart: `${(start / total) * 100}%` }}
    />
  ));
});

const StepKey = memo(function StepKey({
  icon: Icon,
  isDisabled,
  label,
  onPress,
  size,
  isLit = false,
}: {
  icon: typeof IconBack;
  isDisabled: boolean;
  label: string;
  onPress: () => void;
  size: "foot" | "dock" | "flank";
  isLit?: boolean;
}) {
  return (
    <Tooltip content={label} isHeldShut={useTipQuiet()}>
      <Button
        icon={<Icon className={css(size === "dock" && styles.dockGlyph)} />}
        isDisabled={isDisabled}
        isIconOnly
        label={label}
        onClick={onPress}
        variant="secondary"
        css={css.raw(
          size === "flank" && quietKey.outline,
          { paddingInline: "0" },
          keySizes[size],
          isLit && styles.litKey,
        )}
      />
    </Tooltip>
  );
});

/**
 * Previous and next, by turn and by action. A drag redraws the bar for every
 * moment the thumb crosses while the review itself stays the same, so the
 * keys are kept until it changes.
 */
const TurnAndActionKeys = memo(function TurnAndActionKeys({
  review,
  size,
}: {
  review: ReviewModel;
  size: "foot" | "dock" | "flank";
}) {
  const off = review.isOffline ?? false;
  return (
    <>
      <StepKey
        icon={IconTurnBack}
        isDisabled={off || !review.canStepTurnBack}
        label="Previous turn"
        onPress={() => review.onTurnStep(-1)}
        size={size}
      />
      <StepKey
        icon={IconBack}
        isDisabled={off || !review.canStepBack}
        label="Previous action"
        onPress={() => review.onStep(-1)}
        size={size}
      />
      <StepKey
        icon={IconNext}
        isDisabled={off || !review.canStepForward}
        // The phone's Next is lit, unless the exit has its turn to show.
        isLit={size === "dock" && !review.exit?.isYourTurn}
        label="Next action"
        onPress={() => review.onStep(1)}
        size={size}
      />
      <StepKey
        icon={IconTurnNext}
        isDisabled={off || !review.canStepTurnForward}
        label="Next turn"
        onPress={() => review.onTurnStep(1)}
        size={size}
      />
    </>
  );
});

/** An icon key for the phone review bar, filling its cell (log, calculator). */
export function ReviewBarKey({
  icon,
  isDisabled = false,
  label,
  onPress,
}: {
  icon: typeof IconBack;
  isDisabled?: boolean;
  label: string;
  onPress: () => void;
}) {
  return (
    <StepKey icon={icon} isDisabled={isDisabled} label={label} onPress={onPress} size="dock" />
  );
}

/** A live match's way back, the last key of the row, lit for a turn come while the viewer reads. */
function LiveKey({ exit, isInFlank = false }: { exit: LiveExit; isInFlank?: boolean }) {
  const { isYourTurn } = exit;
  // The name, which the words on the key show a shorter form of.
  const name = isYourTurn ? "Your turn: back to live" : "Back to live";
  return (
    <Tooltip content="Back to live (Esc)" isHeldShut={useTipQuiet()}>
      <Button
        aria-keyshortcuts="Escape"
        icon={<IconLast />}
        label={name}
        onClick={exit.onExit}
        variant="secondary"
        css={css.raw(
          isInFlank && quietKey.outline,
          styles.liveKey,
          isInFlank ? styles.liveKeyFlank : styles.liveKeyFoot,
          (isYourTurn || isInFlank) && styles.litKey,
        )}
      >
        <LiveWords isYourTurn={isYourTurn} live="Live" />
      </Button>
    </Tooltip>
  );
}

/** The exit's words: `live`, under "Your turn" when the turn came. */
function LiveWords({ isYourTurn, live }: { isYourTurn: boolean; live: string }) {
  return isYourTurn ? (
    <span className={css(styles.liveWords)}>
      <b className={css(styles.yourTurn)}>Your turn</b>
      <span>{live}</span>
    </span>
  ) : (
    <span>{live}</span>
  );
}

/**
 * A live match's review keys at the foot of an army's side, with the scrubber while the viewer
 * reads. `children` are the screen's own keys, on the last row.
 */
export function FlankReviewKeys({
  children,
  review,
}: {
  children?: ReactNode;
  review: LiveReviewModel;
}) {
  const scrub = useScrubDraft(review);
  return (
    <section
      aria-busy={review.isBusy || undefined}
      aria-label="Review"
      {...{ [REVIEW_BAR]: "" }}
      className={css(styles.flankReview)}
    >
      {review.isAtLatest ? null : <Scrubber review={review} scrub={scrub} />}
      {review.canStepBack || !review.isAtLatest ? (
        <span
          aria-label="Step through the match"
          role="group"
          className={css({ display: "flex" }, styles.flankKeys)}
        >
          <TurnAndActionKeys review={review} size="flank" />
        </span>
      ) : null}
      <span className={css({ display: "flex" }, styles.flankKeys)}>
        {review.isAtLatest ? null : <LiveKey exit={review.exit} isInFlank />}
        {children}
      </span>
    </section>
  );
}

/** The step keys under the board: the keys, the scrubber, the position. */
export function ReviewFoot({ review }: { review: ReviewModel }) {
  const off = review.isOffline ?? false;
  const scrub = useScrubDraft(review);
  return (
    <section
      aria-busy={review.isBusy || undefined}
      aria-label="Review"
      {...{ [REVIEW_BAR]: "" }}
      className={css(styles.foot)}
    >
      <span
        aria-label="Step through the match"
        role="group"
        className={css({ display: "flex", gap: "1" }, styles.keys)}
      >
        <StepKey
          icon={IconFirst}
          isDisabled={off || !review.canStepBack}
          label="Go to the first turn"
          onPress={review.onSeekStart}
          size="foot"
        />
        <TurnAndActionKeys review={review} size="foot" />
        {review.exit ? (
          <LiveKey exit={review.exit} />
        ) : (
          <StepKey
            icon={IconLast}
            isDisabled={off || review.isAtLatest}
            label="Go to the end"
            onPress={review.onSeekLatest}
            size="foot"
          />
        )}
      </span>
      {review.playback ? (
        <span
          aria-label="Play"
          role="group"
          className={css({ display: "flex", alignItems: "center", gap: "1" }, styles.keys)}
        >
          <PlayKey playback={review.playback} size="foot" />
          <SpeedKey playback={review.playback} size="foot" />
        </span>
      ) : null}
      <Scrubber review={review} scrub={scrub} />
    </section>
  );
}

function PhoneBar({
  barRef,
  children,
  keysCss,
  review,
  top,
}: {
  /** Given, the bar can take the focus, though none of its keys has it. */
  barRef?: RefObject<HTMLElement | null>;
  children: ReactNode;
  keysCss?: SystemStyleObject;
  review: ReviewModel;
  /** What happened at this moment, when the game can say. */
  top?: ReactNode;
}) {
  const scrub = useScrubDraft(review);
  return (
    <section
      aria-busy={review.isBusy || undefined}
      aria-label="Review"
      {...{ [REVIEW_BAR]: "" }}
      ref={barRef}
      tabIndex={barRef ? -1 : undefined}
      className={css(styles.phoneBar)}
    >
      {top || review.playback ? (
        <span className={css(styles.phoneTop)}>
          <span className={css(styles.said)}>{top}</span>
          {review.playback ? <SpeedKey playback={review.playback} size="phone" /> : null}
        </span>
      ) : null}
      <Scrubber review={review} scrub={scrub} size="phone" />
      <span className={css(styles.phoneKeys, keysCss)}>
        <TurnAndActionKeys review={review} size="dock" />
        {review.playback ? <PlayKey playback={review.playback} size="dock" /> : null}
        {children}
      </span>
    </section>
  );
}

/** Reviewing a live match on a phone, in place of the dock. */
export function PhoneReviewBar({ review, said }: { review: LiveReviewModel; said?: ReactNode }) {
  const { isYourTurn, onExit } = review.exit;
  // The key that began the review goes as the bar comes, and takes the focus
  // with it: the bar takes it instead, so the next Tab is among its keys.
  const barRef = useRef<HTMLElement>(null);
  useEffect(() => {
    const active = document.activeElement;
    if (active === null || active === document.body) barRef.current?.focus(scriptFocusOptions());
  }, []);
  return (
    <PhoneBar barRef={barRef} keysCss={styles.phoneKeysReview} review={review} top={said}>
      <Button
        label={isYourTurn ? "Your turn: back to live" : "Back to live"}
        onClick={onExit}
        variant="secondary"
        css={css.raw(styles.dockWide, isYourTurn && styles.litKey)}
      >
        <LiveWords isYourTurn={isYourTurn} live="Back to live" />
      </Button>
    </PhoneBar>
  );
}

/** A replay on a phone: the step keys and whatever the screen adds. */
export function PhoneReplayBar({
  extra,
  review,
  said,
}: {
  extra?: ReactNode;
  review: ReviewModel;
  said?: ReactNode;
}) {
  return (
    <PhoneBar review={review} top={said}>
      {extra}
    </PhoneBar>
  );
}

// On a phone held sideways the foot crosses the screen, with room for keys a
// finger hits.
const footHeight = css.raw({
  blockSize: {
    base: matchLayout.stepKey,
    _sideways: matchLayout.target,
    _coarse: { base: matchLayout.stepKey, _sideways: matchLayout.target },
  },
});
const keyHeight = css.raw({
  blockSize: { base: matchLayout.target, _coarse: matchLayout.target },
});

const keySizes = {
  foot: css.raw(footHeight, {
    inlineSize: { base: matchLayout.stepKey, _sideways: matchLayout.target },
    minInlineSize: { base: matchLayout.stepKey, _sideways: matchLayout.target },
  }),
  dock: css.raw({
    inlineSize: "100%",
    // A replay's dock holds seven keys on the narrowest phone.
    minInlineSize: matchLayout.target,
    blockSize: { base: "52px", _coarse: "52px" },
  }),
  flank: css.raw(keyHeight, { flex: "1 1 0", minInlineSize: "0" }),
};

const styles = {
  foot: css.raw({
    display: "flex",
    flexWrap: "wrap",
    alignItems: "center",
    gap: "3",
    minInlineSize: "0",
    blockSize: "100%",
    paddingBlock: { base: "2", _sideways: "0" },
    paddingInline: "4",
    backgroundColor: "ink.900",
    color: "text.body",
  }),
  keys: css.raw({ flexShrink: "0" }),
  dockGlyph: css.raw({ width: matchLayout.dockGlyph, height: matchLayout.dockGlyph }),
  speedKey: css.raw({
    minInlineSize: matchLayout.target,
    paddingInline: "2",
    fontVariantNumeric: "tabular-nums",
  }),
  footHeight,
  keyHeight,
  litKey: css.raw({
    backgroundColor: { base: "ink.100", _hover: "ink.100", _active: "ink.100" },
    color: "ink.950",
  }),
  dockWide: css.raw({ blockSize: { base: "52px", _coarse: "52px" }, minInlineSize: "0" }),
  flankReview: css.raw({ display: "grid", gridTemplateColumns: "minmax(0, 1fr)", gap: "1.5" }),
  flankKeys: css.raw({ gap: "1.5" }),
  liveKeyFlank: css.raw(keyHeight, { flexGrow: "1", flexBasis: "0", minInlineSize: "0" }),
  liveKeyFoot: css.raw(footHeight, { minInlineSize: "96px" }),
  // Room for "Your turn" over "Live", so the scrubber keeps its length.
  liveKey: css.raw({
    inlineSize: "96px",
    gap: "1.5",
    paddingInline: "2",
    fontSize: "13",
    fontWeight: "650",
  }),
  liveWords: css.raw({
    display: "flex",
    flexDirection: "column",
    alignItems: "start",
    lineHeight: "1.1",
  }),
  yourTurn: css.raw({ fontSize: "12", fontWeight: "700" }),
  scrub: css.raw({
    display: "flex",
    alignItems: "center",
    position: "relative",
    flexGrow: "1",
    minInlineSize: "80px",
    blockSize: "36px",
  }),
  scrubPhone: css.raw({ blockSize: "44px" }),
  track: css.raw({
    position: "absolute",
    insetInline: "0",
    insetBlockStart: "50%",
    blockSize: "6px",
    marginBlockStart: "[calc(-1 * {spacing.1})]",
    backgroundColor: "ink.800",
  }),
  played: css.raw({
    position: "absolute",
    insetBlock: "0",
    insetInlineStart: "0",
    backgroundColor: "ink.300",
  }),

  tick: css.raw({
    position: "absolute",
    insetBlockStart: "-5px",
    inlineSize: "2px",
    blockSize: "16px",
    marginInlineStart: "[-1px]",
    backgroundColor: "ink.600",
  }),

  range: css.raw({
    position: "relative",
    zIndex: "1",
    inlineSize: "100%",
    blockSize: "100%",
    margin: "0",
    appearance: "none",
    backgroundColor: "transparent",
    cursor: { base: "pointer", _disabled: "default" },
    "&::-webkit-slider-runnable-track": { blockSize: "18px", backgroundColor: "transparent" },
    "&::-moz-range-track": { backgroundColor: "transparent" },
    "&::-webkit-slider-thumb": {
      appearance: "none",
      inlineSize: "18px",
      blockSize: "18px",
      borderRadius: "50%",
      borderStyle: "none",
      backgroundColor: "text",
      boxShadow: "0 0 0 2px {colors.ink.950}",
      cursor: "pointer",
    },
    "&::-moz-range-thumb": {
      appearance: "none",
      inlineSize: "18px",
      blockSize: "18px",
      borderRadius: "50%",
      borderStyle: "none",
      backgroundColor: "text",
      boxShadow: "0 0 0 2px {colors.ink.950}",
      cursor: "pointer",
    },
  }),
  phoneBar: css.raw({
    display: "grid",
    flexGrow: "1",
    minInlineSize: "0",
    gridTemplateColumns: "minmax(0, 1fr)",
    rowGap: "1",
    paddingBlockStart: "2",
    paddingInline: "3",
    paddingBlockEnd: "[calc({spacing.3} + env(safe-area-inset-bottom, 0px))]",
    backgroundColor: "ink.900",
    color: "text.body",
  }),
  phoneTop: css.raw({
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    minInlineSize: "0",
    gap: "2.5",
    minBlockSize: "20px",
  }),
  said: css.raw({
    display: "flex",
    minInlineSize: "0",
    overflow: "hidden",
    textOverflow: "ellipsis",
    whiteSpace: "nowrap",
    color: "text",
    fontSize: "13.5",
  }),
  phoneKeys: css.raw({
    flexDirection: "column",
    display: "grid",
    gridAutoColumns: "minmax(0, 1fr)",
    gridAutoFlow: "column",
    gap: "2",
  }),
  phoneKeysReview: css.raw({ gridTemplateColumns: "repeat(4, 52px) minmax(0, 1fr)" }),
};
