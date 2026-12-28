import { NumberInput } from "#/ui/NumberInput.tsx";
import { useState } from "react";
import {
  CLOCK_PRESETS,
  DAY_MS,
  HOUR_MS,
  MINUTE_MS,
  findClockPreset,
  formatClockTerms,
} from "#/matches/match_clock.ts";
import { Select } from "#/ui/Select.tsx";
import { MAX_CLOCK_MS, type MatchClock } from "#/matches/schemas.ts";
import { css } from "#styled/css";

type ClockUnit = "minutes" | "hours" | "days";

const UNIT_MS: Record<ClockUnit, number> = {
  minutes: MINUTE_MS,
  hours: HOUR_MS,
  days: DAY_MS,
};

const UNIT_OPTIONS = [
  { value: "minutes", label: "Minutes" },
  { value: "hours", label: "Hours" },
  { value: "days", label: "Days" },
];

/** One of the clock's three terms, as the host is typing it. */
interface DurationDraft {
  count: number;
  unit: ClockUnit;
}

interface ClockDraft {
  initial: DurationDraft;
  increment: DurationDraft;
  max: DurationDraft;
}

/**
 * A span in the largest unit that divides it whole.
 *
 * A host who set two days and comes back to the field reads two days, not
 * 2,880 minutes.
 */
function toDraft(ms: number): DurationDraft {
  if (ms > 0 && ms % DAY_MS === 0) return { count: ms / DAY_MS, unit: "days" };
  if (ms > 0 && ms % HOUR_MS === 0) return { count: ms / HOUR_MS, unit: "hours" };
  return { count: Math.round(ms / MINUTE_MS), unit: "minutes" };
}

const toMs = (draft: DurationDraft): number => Math.round(draft.count * UNIT_MS[draft.unit]);

const toClock = (draft: ClockDraft): MatchClock => ({
  initialMs: toMs(draft.initial),
  incrementMs: toMs(draft.increment),
  maxBankMs: toMs(draft.max),
});

const draftFrom = (clock: MatchClock): ClockDraft => ({
  initial: toDraft(clock.initialMs),
  increment: toDraft(clock.incrementMs),
  max: toDraft(clock.maxBankMs),
});

/** Why a clock cannot be used, or null when it can. */
export function validateClock(clock: MatchClock): string | null {
  const terms = [clock.initialMs, clock.incrementMs, clock.maxBankMs];
  if (!terms.every((term) => Number.isSafeInteger(term) && term >= 0)) {
    return "Every part of the clock has to be a whole number of minutes, hours, or days.";
  }
  if (clock.initialMs < MINUTE_MS || clock.maxBankMs < MINUTE_MS) {
    return "Give each army at least a minute to start with.";
  }
  if (clock.maxBankMs < clock.initialMs) {
    return "An army cannot bank less time than it starts with, so raise the ceiling.";
  }
  if (terms.some((term) => term > MAX_CLOCK_MS)) {
    return "No part of the clock may run past 30 days.";
  }
  return null;
}

/**
 * The pace as option cards; Custom's three fields appear only once it is
 * chosen. A host is choosing a pace, not three durations.
 */
export function ClockSettings({
  clock,
  onChange,
}: {
  clock: MatchClock;
  onChange: (clock: MatchClock) => void;
}) {
  const preset = findClockPreset(clock);
  const [draft, setDraft] = useState<ClockDraft>(() => draftFrom(clock));
  // A host who opens the fields, tries a pace, and comes back expects to find
  // the terms they were writing, so the draft outlives a trip through a preset.
  const [isCustom, setIsCustom] = useState(() => preset === null);
  const isPresetChosen = (id: string) => !isCustom && preset?.id === id;

  const editDraft = (next: ClockDraft): void => {
    setDraft(next);
    onChange(toClock(next));
  };

  return (
    <div className={css(styles.root)}>
      <div aria-label="Clock" role="radiogroup" className={css(styles.options)}>
        {CLOCK_PRESETS.map((option) => (
          <OptionCard
            isChosen={isPresetChosen(option.id)}
            key={option.id}
            name={option.name}
            onChoose={() => {
              setIsCustom(false);
              onChange(option.clock);
            }}
            terms={formatClockTerms(option.clock)}
          />
        ))}
        <OptionCard
          isChosen={isCustom}
          name="Custom"
          onChoose={() => {
            setIsCustom(true);
            onChange(toClock(draft));
          }}
          terms={isCustom ? formatClockTerms(clock) : null}
        />
      </div>

      {isCustom ? (
        <div className={css(styles.fields)}>
          <DurationField
            label="Starting bank"
            onChange={(initial) => editDraft({ ...draft, initial })}
            value={draft.initial}
          />
          <DurationField
            label="Added a turn"
            minCount={0}
            onChange={(increment) => editDraft({ ...draft, increment })}
            value={draft.increment}
          />
          <DurationField
            label="Bank ceiling"
            onChange={(max) => editDraft({ ...draft, max })}
            value={draft.max}
          />
        </div>
      ) : null}
    </div>
  );
}

/** A pace as a card: its name over its terms in mono. */
function OptionCard({
  isChosen,
  name,
  onChoose,
  terms,
}: {
  isChosen: boolean;
  name: string;
  onChoose: () => void;
  terms: string | null;
}) {
  return (
    <button
      aria-checked={isChosen}
      onClick={onChoose}
      role="radio"
      type="button"
      className={css(styles.card, isChosen && styles.cardChosen)}
    >
      <b className={css(styles.cardName)}>{name}</b>
      <span className={css(styles.cardTerms)}>{terms}</span>
    </button>
  );
}

/**
 * One term of the clock: a count and the unit it is counted in.
 *
 * Changing the unit keeps the number and changes what it means, because a host
 * who set seven and wants hours is correcting the unit, not the count.
 */
function DurationField({
  label,
  minCount = 1,
  onChange,
  value,
}: {
  label: string;
  minCount?: number;
  onChange: (value: DurationDraft) => void;
  value: DurationDraft;
}) {
  return (
    <div className={css(styles.field)}>
      <NumberInput
        label={label}
        max={Math.floor(MAX_CLOCK_MS / UNIT_MS[value.unit])}
        min={minCount}
        onChange={(count) => onChange({ ...value, count })}
        value={value.count}
      />
      <Select
        isLabelHidden
        label={`${label} unit`}
        onChange={(unit) => onChange({ ...value, unit: unit as ClockUnit })}
        options={UNIT_OPTIONS}
        value={value.unit}
        width="100%"
      />
    </div>
  );
}

const styles = {
  root: css.raw({ display: "grid", gap: "4" }),
  options: css.raw({
    flexDirection: "column",
    display: "grid",
    gridTemplateColumns: "repeat(3, minmax(0, 1fr))",
    gap: "2",
  }),
  card: css.raw({
    display: "flex",
    flexDirection: "column",
    alignItems: "flex-start",
    gap: "0.5",
    minInlineSize: "0",
    minBlockSize: "44px",
    paddingBlock: { base: "3", _phone: "2.5" },
    paddingInline: { base: "3.5", _phone: "2.5" },
    borderColor: "rule.strong",
    borderStyle: "solid",
    borderWidth: "1px",
    backgroundColor: "ink.850",
    color: "text",
    textAlign: "start",
    cursor: "pointer",
    transitionProperty: "border-color, background-color",
    transitionDuration: { base: "90ms", _reducedMotion: "0s" },
    transitionTimingFunction: "step",
  }),
  cardChosen: css.raw({
    borderColor: "mark",
    backgroundColor: "mark.wash",
    boxShadow: "inset 0 0 0 1px {colors.mark}",
  }),
  cardName: css.raw({ fontSize: "15", fontWeight: "700" }),
  cardTerms: css.raw({ textStyle: "figure", fontSize: "12.5", color: "text" }),
  fields: css.raw({ display: "grid", gap: "3" }),
  field: css.raw({
    flexDirection: "column",
    display: "grid",
    gridTemplateColumns: "minmax(0, 1fr) 128px",
    alignItems: "end",
    gap: "2",
  }),
};
