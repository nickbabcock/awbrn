import { Text } from "@astryxdesign/core/Text";
import { HStack, Stack } from "@astryxdesign/core/Stack";
import { Icon } from "@astryxdesign/core/Icon";
import { radiusVars, spacingVars } from "@astryxdesign/core/theme/tokens.stylex";
import * as stylex from "@stylexjs/stylex";
import { memo, useEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { scriptFocusOptions } from "#/canvas_courier/input_modality.ts";
import { matchKeyStyles } from "#/matches/components/MatchKeys.tsx";
import { matchLayout } from "#/matches/components/matchLayout.stylex.ts";
import { REVIEW_BAR } from "#/matches/components/dock_settle.ts";
import { useQuietTip } from "#/components/tip_quiet.ts";
import { pageLayout } from "#/ui/pageLayout.stylex.ts";
import { awbrnVars } from "#/themes/awbrnTokens.stylex.ts";
import { Button } from "#/ui/Button.tsx";
import { figureStyles } from "#/ui/Figure.tsx";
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
  /** `Live` for a match still being played, `End` for an archive. */
  latestLabel: string;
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
  /** An archive has an end to jump to; a live match ends at Live. */
  hasLastKey: boolean;
  /** A live match's way back to live, the last key of the row; absent for an archive. */
  exit?: LiveExit;
  /** An archive can play itself; a live match cannot. */
  playback?: PlaybackModel;
}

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
      xstyle={[styles.speedKey, size === "foot" ? styles.speedFoot : styles.speedPhone]}
    />
  );
}

function positionLabel(review: ReviewModel, held: number | null): ReactNode {
  if (review.position === null || (review.isAtLatest && held === null)) {
    // A live match's exit key says Live; the count's slot waits empty.
    return review.exit ? null : <b>{review.latestLabel}</b>;
  }
  return (
    <>
      <b>{held ?? review.position.index}</b> / {review.position.total}
    </>
  );
}

function Position({ held, review }: { held: number | null; review: ReviewModel }) {
  // Room for the widest label this total can show, held whether it shows or
  // not, so the scrubber beside it keeps its length.
  const total = String(review.position?.total ?? "");
  return (
    <Text
      color="inherit"
      type="inherit"
      xstyle={[figureStyles.figure, styles.position, styles.positionFits(total.length * 2 + 3)]}
    >
      {positionLabel(review, held)}
    </Text>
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
    <HStack as="span" align="center" xstyle={[styles.scrub, size === "phone" && styles.scrubPhone]}>
      <Text color="inherit" type="inherit" aria-hidden="true" xstyle={styles.track}>
        <i {...stylex.props(styles.played, styles.playedTo(percent))} />
        {total === 0 ? null : <DayTicks starts={review.dayStarts} total={total} />}
      </Text>
      <input
        aria-label="Moment of the match"
        aria-valuetext={
          review.isAtLatest && held === null ? review.latestLabel : `${shown} of ${total}`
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
        {...stylex.props(styles.range)}
      />
    </HStack>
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
    <s key={start} {...stylex.props(styles.tick, styles.tickAt((start / total) * 100))} />
  ));
});

const StepKey = memo(function StepKey({
  icon,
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
  const { ref, tip } = useQuietTip(label, label);
  return (
    <>
      <Button
        icon={<Icon icon={icon} xstyle={size === "dock" && styles.dockGlyph} />}
        isDisabled={isDisabled}
        isIconOnly
        label={label}
        onClick={onPress}
        ref={ref}
        variant="secondary"
        xstyle={[
          size === "foot" ? styles.footKey : styles.dockKey,
          size === "flank" && [matchKeyStyles.outline, styles.flankKey],
          isLit && styles.litKey,
        ]}
      />
      {tip}
    </>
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

/**
 * A live match's way back, the last key of the desktop row, lit for a turn
 * come while the viewer reads. At live it is marked disabled, as the step
 * keys with nowhere to go are, and stays in the Tab order, so a key that
 * holds the focus as the reading ends keeps it.
 */
function LiveKey({
  exit,
  isInFlank = false,
  isLive,
}: {
  exit: LiveExit;
  isInFlank?: boolean;
  isLive: boolean;
}) {
  const isYourTurn = exit.isYourTurn && !isLive;
  // The name, which the words on the key show a shorter form of.
  const name = isLive ? "Live" : isYourTurn ? "Your turn: back to live" : "Back to live";
  const { ref, describedBy, tip } = useQuietTip(
    isLive ? "You're live" : "Back to live (Esc)",
    name,
  );
  return (
    <>
      <Button
        aria-describedby={describedBy}
        aria-keyshortcuts={isLive ? undefined : "Escape"}
        icon={<Icon icon={IconLast} />}
        isDisabled={isLive}
        label={name}
        onClick={exit.onExit}
        ref={ref}
        variant="secondary"
        xstyle={[
          styles.footKey,
          styles.liveKey,
          isInFlank && matchKeyStyles.outline,
          isInFlank && styles.liveKeyFlank,
          isYourTurn && styles.litKey,
        ]}
      >
        <LiveWords isYourTurn={isYourTurn} live="Live" />
      </Button>
      {tip}
    </>
  );
}

/** The exit's words: `live`, under "Your turn" when the turn came. */
function LiveWords({ isYourTurn, live }: { isYourTurn: boolean; live: string }) {
  return isYourTurn ? (
    <Stack as="span" xstyle={styles.liveWords}>
      <b {...stylex.props(styles.yourTurn)}>Your turn</b>
      <span>{live}</span>
    </Stack>
  ) : (
    <span>{live}</span>
  );
}

/**
 * A live match's review keys at the foot of an army's side, in the color of
 * its ground. The scrubber joins them while the viewer reads. `children` are
 * the screen's own keys, which share the last row.
 */
export function FlankReviewKeys({
  children,
  review,
}: {
  children?: ReactNode;
  review: ReviewModel;
}) {
  const scrub = useScrubDraft(review);
  return (
    <section
      aria-busy={review.isBusy || undefined}
      aria-label="Review"
      {...{ [REVIEW_BAR]: "" }}
      {...stylex.props(styles.flankReview)}
    >
      {review.isAtLatest ? null : (
        <HStack align="center" as="span" gap={2}>
          <Scrubber review={review} scrub={scrub} />
          <Position held={scrub.held} review={review} />
        </HStack>
      )}
      <HStack as="span" aria-label="Step through the match" role="group" xstyle={styles.flankKeys}>
        <TurnAndActionKeys review={review} size="flank" />
      </HStack>
      <HStack as="span" xstyle={styles.flankKeys}>
        {review.exit && !review.isAtLatest ? (
          <LiveKey exit={review.exit} isInFlank isLive={false} />
        ) : null}
        {children}
      </HStack>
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
      {...stylex.props(styles.foot)}
    >
      <HStack
        as="span"
        aria-label="Step through the match"
        gap={1}
        role="group"
        xstyle={styles.keys}
      >
        <StepKey
          icon={IconFirst}
          isDisabled={off || !review.canStepBack}
          label="Go to the first turn"
          onPress={review.onSeekStart}
          size="foot"
        />
        <TurnAndActionKeys review={review} size="foot" />
        {review.exit ? <LiveKey exit={review.exit} isLive={review.isAtLatest} /> : null}
        {review.hasLastKey ? (
          <StepKey
            icon={IconLast}
            isDisabled={off || review.isAtLatest}
            label={`Go to the ${review.latestLabel.toLowerCase()}`}
            onPress={review.onSeekLatest}
            size="foot"
          />
        ) : null}
      </HStack>
      {review.playback ? (
        <HStack
          as="span"
          align="center"
          aria-label="Play"
          gap={1}
          role="group"
          xstyle={styles.keys}
        >
          <PlayKey playback={review.playback} size="foot" />
          <SpeedKey playback={review.playback} size="foot" />
        </HStack>
      ) : null}
      <Scrubber review={review} scrub={scrub} />
      <Position held={scrub.held} review={review} />
    </section>
  );
}

function PhoneBar({
  barRef,
  children,
  keysXstyle,
  review,
  top,
}: {
  /** Given, the bar can take the focus, though none of its keys has it. */
  barRef?: RefObject<HTMLElement | null>;
  children: ReactNode;
  keysXstyle?: stylex.StyleXStyles;
  review: ReviewModel;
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
      {...stylex.props(styles.phoneBar)}
    >
      <HStack as="span" align="center" justify="between" xstyle={styles.phoneTop}>
        {top}
        <HStack as="span" align="center" gap={2} xstyle={styles.keys}>
          {review.playback ? <SpeedKey playback={review.playback} size="phone" /> : null}
          <Position held={scrub.held} review={review} />
        </HStack>
      </HStack>
      <Scrubber review={review} scrub={scrub} size="phone" />
      <Stack as="span" xstyle={[styles.phoneKeys, keysXstyle]}>
        <TurnAndActionKeys review={review} size="dock" />
        {review.playback ? <PlayKey playback={review.playback} size="dock" /> : null}
        {children}
      </Stack>
    </section>
  );
}

/** Reviewing a live match on a phone, in place of the dock. */
export function PhoneReviewBar({ review }: { review: ReviewModel }) {
  const isYourTurn = review.exit?.isYourTurn ?? false;
  // The key that began the review goes as the bar comes, and takes the focus
  // with it: the bar takes it instead, so the next Tab is among its keys.
  const barRef = useRef<HTMLElement>(null);
  useEffect(() => {
    const active = document.activeElement;
    if (active === null || active === document.body) barRef.current?.focus(scriptFocusOptions());
  }, []);
  return (
    <PhoneBar barRef={barRef} keysXstyle={styles.phoneKeysReview} review={review}>
      <Button
        label={isYourTurn ? "Your turn: back to live" : "Back to live"}
        onClick={review.exit?.onExit ?? review.onSeekLatest}
        variant="secondary"
        xstyle={[styles.dockWide, isYourTurn && styles.litKey]}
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
  /** What happened at this moment, when the game can say. */
  said?: ReactNode;
}) {
  return (
    <PhoneBar
      review={review}
      top={
        <HStack as="span" xstyle={styles.said}>
          {said}
        </HStack>
      }
    >
      {extra}
    </PhoneBar>
  );
}

const styles = stylex.create({
  foot: {
    display: "flex",
    alignItems: "center",
    gap: spacingVars["--spacing-3"],
    minInlineSize: 0,
    blockSize: "100%",
    paddingBlock: {
      default: spacingVars["--spacing-2"],
      [pageLayout.sidewaysMedia]: 0,
    },
    paddingInline: spacingVars["--spacing-4"],
    backgroundColor: awbrnVars.ink900,
    color: awbrnVars.textOnInk,
  },
  keys: {
    flexShrink: 0,
  },
  // On a phone held sideways the foot crosses the screen, with room for keys
  // a finger hits.
  footKey: {
    inlineSize: {
      default: matchLayout.stepKey,
      [pageLayout.sidewaysMedia]: matchLayout.target,
    },
    minInlineSize: {
      default: matchLayout.stepKey,
      [pageLayout.sidewaysMedia]: matchLayout.target,
    },
    blockSize: {
      default: matchLayout.stepKey,
      [pageLayout.sidewaysMedia]: matchLayout.target,
    },
    paddingInline: 0,
  },
  dockKey: {
    inlineSize: "100%",
    // A replay's dock holds seven keys on the narrowest phone.
    minInlineSize: matchLayout.target,
    blockSize: "52px",
    paddingInline: 0,
  },
  dockGlyph: {
    width: matchLayout.dockGlyph,
    height: matchLayout.dockGlyph,
  },
  speedKey: {
    minInlineSize: matchLayout.target,
    paddingInline: spacingVars["--spacing-2"],
    fontVariantNumeric: "tabular-nums",
  },
  speedFoot: {
    blockSize: {
      default: matchLayout.stepKey,
      [pageLayout.sidewaysMedia]: matchLayout.target,
    },
  },
  speedPhone: {
    blockSize: matchLayout.target,
  },
  litKey: {
    backgroundColor: awbrnVars.ink100,
    color: awbrnVars.ink950,
  },
  dockWide: {
    blockSize: "52px",
    minInlineSize: 0,
  },
  flankReview: {
    display: "grid",
    gridTemplateColumns: "minmax(0, 1fr)",
    gap: spacingVars["--spacing-1-5"],
  },
  flankKeys: {
    gap: spacingVars["--spacing-1-5"],
  },
  flankKey: {
    flex: "1 1 0",
    inlineSize: "auto",
    minInlineSize: 0,
    blockSize: "44px",
  },
  liveKeyFlank: {
    flexGrow: 1,
    flexBasis: 0,
    minInlineSize: 0,
    blockSize: "44px",
  },
  // Room for "Your turn" over "Live", so the scrubber keeps its length.
  liveKey: {
    inlineSize: "96px",
    minInlineSize: "96px",
    gap: spacingVars["--spacing-1-5"],
    paddingInline: spacingVars["--spacing-2"],
    fontSize: awbrnVars.text13,
    fontWeight: 650,
  },
  liveWords: {
    alignItems: "start",
    lineHeight: 1.1,
  },
  yourTurn: {
    fontSize: awbrnVars.text12,
    fontWeight: 700,
  },
  scrub: {
    position: "relative",
    flexGrow: 1,
    minInlineSize: "80px",
    blockSize: "36px",
  },
  scrubPhone: {
    blockSize: "44px",
  },
  track: {
    position: "absolute",
    insetInline: 0,
    insetBlockStart: "50%",
    blockSize: "6px",
    marginBlockStart: `calc(-1 * ${spacingVars["--spacing-1"]})`,
    borderRadius: radiusVars["--radius-inner"],
    backgroundColor: awbrnVars.ink800,
  },
  played: {
    position: "absolute",
    insetBlock: 0,
    insetInlineStart: 0,
    borderRadius: radiusVars["--radius-inner"],
    backgroundColor: awbrnVars.ink300,
  },
  playedTo: (percent: number) => ({
    inlineSize: `${percent}%`,
  }),
  tick: {
    position: "absolute",
    insetBlockStart: "-5px",
    inlineSize: "2px",
    blockSize: "16px",
    marginInlineStart: "-1px",
    backgroundColor: awbrnVars.ink600,
  },
  tickAt: (percent: number) => ({
    insetInlineStart: `${percent}%`,
  }),
  range: {
    position: "relative",
    zIndex: 1,
    inlineSize: "100%",
    blockSize: "100%",
    margin: 0,
    appearance: "none",
    backgroundColor: "transparent",
    cursor: {
      default: "pointer",
      ":disabled": "default",
    },
    "::-webkit-slider-runnable-track": {
      blockSize: "18px",
      backgroundColor: "transparent",
    },
    "::-moz-range-track": {
      backgroundColor: "transparent",
    },
    "::-webkit-slider-thumb": {
      appearance: "none",
      inlineSize: "18px",
      blockSize: "18px",
      borderRadius: "50%",
      borderStyle: "none",
      backgroundColor: awbrnVars.textOnInkStrong,
      boxShadow: `0 0 0 2px ${awbrnVars.ink950}`,
      cursor: "pointer",
    },
    "::-moz-range-thumb": {
      appearance: "none",
      inlineSize: "18px",
      blockSize: "18px",
      borderRadius: "50%",
      borderStyle: "none",
      backgroundColor: awbrnVars.textOnInkStrong,
      boxShadow: `0 0 0 2px ${awbrnVars.ink950}`,
      cursor: "pointer",
    },
  },
  position: {
    flexShrink: 0,
    color: "inherit",
    fontSize: awbrnVars.text13,
    fontWeight: 500,
    textAlign: "end",
    whiteSpace: "nowrap",
  },
  positionFits: (chars: number) => ({
    inlineSize: `${chars}ch`,
    minInlineSize: `${chars}ch`,
  }),
  phoneBar: {
    display: "grid",
    flexGrow: 1,
    minInlineSize: 0,
    gridTemplateColumns: "minmax(0, 1fr)",
    rowGap: spacingVars["--spacing-1"],
    paddingBlockStart: spacingVars["--spacing-2"],
    paddingInline: spacingVars["--spacing-3"],
    paddingBlockEnd: `calc(${spacingVars["--spacing-3"]} + env(safe-area-inset-bottom, 0px))`,
    backgroundColor: awbrnVars.ink900,
    color: awbrnVars.textOnInk,
  },
  phoneTop: {
    minInlineSize: 0,
    gap: awbrnVars.spacing2_5,
    minBlockSize: "20px",
  },
  said: {
    minInlineSize: 0,
    overflow: "hidden",
    textOverflow: "ellipsis",
    whiteSpace: "nowrap",
    color: awbrnVars.textOnInkStrong,
    fontSize: awbrnVars.text13_5,
  },
  phoneKeys: {
    display: "grid",
    gridAutoColumns: "minmax(0, 1fr)",
    gridAutoFlow: "column",
    gap: spacingVars["--spacing-2"],
  },
  phoneKeysReview: {
    gridTemplateColumns: "repeat(4, 52px) minmax(0, 1fr)",
  },
});
