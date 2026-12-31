import type { ReactNode } from "react";
import {
  activateLabel,
  coPower,
  formatStars,
  powerName,
  PowerStars,
  readyPowers,
} from "#/matches/components/Armies.tsx";
import { matchKeyStyles } from "#/matches/components/MatchKeys.tsx";
import { readPowerMeter, type ActivatablePowerLevel } from "#/replay/power_meter.ts";
import { Button } from "#/ui/Button.tsx";
import { IconClose } from "#/ui/icons.tsx";
import type { PlayerRosterEntry } from "#/wasm/awbrn_wasm.js";
import { css } from "#styled/css";
import { Stack } from "#styled/jsx";

/** The ground a phone's keys stand on: your army's, or ink for somebody watching. */
export function PhoneDock({
  children,
  factionCode,
}: {
  children: ReactNode;
  factionCode: string | null;
}) {
  return (
    <div
      data-army={factionCode}
      className={css(
        styles.dock,
        factionCode !== null && { backgroundColor: "army.wash", color: "army.text" },
      )}
    >
      {children}
    </div>
  );
}

/**
 * The dock's three places, which never move: End turn, the power or the way
 * out of what is chosen, and what comes next.
 */
export function DockSlots({
  end,
  main,
  middle,
}: {
  end: ReactNode;
  main: ReactNode;
  middle: ReactNode;
}) {
  return (
    <>
      {end === null ? null : <div className={css(styles.end)}>{end}</div>}
      {middle === null ? null : <div className={css(styles.middle)}>{middle}</div>}
      <div className={css(styles.main)}>{main}</div>
    </>
  );
}

/** The middle key while something is chosen: let go of it. */
export function DockStopKey({ label, onPress }: { label: string; onPress: () => void }) {
  return (
    <Button
      icon={<IconClose size={24} />}
      isIconOnly
      label={label}
      onClick={onPress}
      variant="secondary"
      css={css.raw(matchKeyStyles.floating, styles.key)}
    />
  );
}

/** The middle key otherwise: the power's charge, which arms it once it is full. */
export function DockPowerKey({
  entry,
  onArm,
  onOpen,
}: {
  entry: PlayerRosterEntry;
  /** Set once a power is ready to use. */
  onArm?: () => void;
  /** Before then, the key opens the army, with what each power does. */
  onOpen?: () => void;
}) {
  const meter = readPowerMeter(entry);
  const ready = readyPowers(entry).at(-1);
  if (meter === null) return null;
  if (entry.activePower !== undefined) {
    const name = powerName(entry, entry.activePower);
    return (
      <Button
        data-army={entry.displayFactionCode}
        label={`${name} in effect`}
        onClick={onOpen}
        variant="secondary"
        css={css.raw(styles.key, styles.powerOn, {
          backgroundColor: { base: "army.accent", _hover: "army.accent", _active: "army.accent" },
          color: "army.on",
        })}
      >
        {name}
      </Button>
    );
  }
  const isReady = onArm !== undefined && ready !== undefined;
  return (
    <Button
      label={
        isReady ? activateLabel(entry, ready) : `CO power: ${formatStars(meter.charged)} stars`
      }
      onClick={isReady ? onArm : onOpen}
      variant="secondary"
      css={css.raw(styles.key, styles.power, isReady && styles.powerReady)}
    >
      <Stack align="center" gap="1" as="span">
        <PowerStars entry={entry} isShort size={isReady ? 16 : 20} />
        {isReady ? <span className={css(styles.powerWord)}>Power</span> : null}
      </Stack>
    </Button>
  );
}

/** The power chosen, over the dock's keys: its name and what it does. */
export function ArmedPower({
  entry,
  level,
}: {
  entry: PlayerRosterEntry;
  level: ActivatablePowerLevel;
}) {
  return (
    <div role="status" className={css(styles.armed)}>
      <b className={css(styles.armedName)}>{powerName(entry, level)}</b>
      <span>{coPower(entry, level)?.effect}</span>
    </div>
  );
}

const styles = {
  dock: css.raw({
    display: "flex",
    flexDirection: "column",
    gap: "0",
    position: "relative",
    backgroundColor: "ink.900",
    color: "text.body",
  }),
  end: css.raw({ display: "flex", flexDirection: "column", flexShrink: "0", inlineSize: "104px" }),
  middle: css.raw({
    display: "flex",
    flexDirection: "column",
    flexShrink: "0",
    inlineSize: { base: "72px", _sideways: "48px" },
  }),
  main: css.raw({
    display: "flex",
    flexDirection: "column",
    flexGrow: "1",
    minInlineSize: "0",
    justifyContent: "center",
  }),
  key: css.raw({
    inlineSize: "100%",
    minInlineSize: "0",
    blockSize: { base: "56px", _coarse: "56px" },
    paddingInline: "0",
  }),
  power: css.raw({
    borderColor: "transparent",
    backgroundColor: { base: "transparent", _hover: "transparent", _active: "transparent" },
    color: "inherit",
  }),
  powerReady: css.raw({
    borderColor: "mark",
    backgroundColor: { base: "ink.900", _hover: "ink.900", _active: "ink.900" },
    color: "text",
  }),
  powerOn: css.raw({
    borderColor: "transparent",
    fontSize: "14",
    fontStretch: "75%",
    fontWeight: "900",
    lineHeight: "1.05",
    whiteSpace: "normal",
  }),
  powerWord: css.raw({ fontSize: "13", fontWeight: "700", lineHeight: "1" }),
  armed: css.raw({
    display: "flex",
    flexDirection: "column",
    gap: "1",
    paddingBlockStart: "2.5",
    paddingInline: "3.5",
    color: "text",
    fontSize: "15",
    fontWeight: "600",
    lineHeight: "1.3",
  }),
  armedName: css.raw({
    fontSize: "24",
    fontStretch: "112%",
    fontWeight: "900",
    letterSpacing: "-0.01em",
    lineHeight: "1.05",
  }),
};
