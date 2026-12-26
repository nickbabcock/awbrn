import { Icon } from "@astryxdesign/core/Icon";
import { Stack, VStack } from "@astryxdesign/core/Stack";
import { Text } from "@astryxdesign/core/Text";
import * as stylex from "@stylexjs/stylex";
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
import { awbrnVars } from "#/themes/awbrnTokens.stylex.ts";
import { Button } from "#/ui/Button.tsx";
import { factionColorVar } from "#/ui/faction_colors.ts";
import { IconClose } from "#/ui/icons.tsx";
import { pageLayout } from "#/ui/pageLayout.stylex.ts";
import type { PlayerRosterEntry } from "#/wasm/awbrn_wasm.js";

/** The ground a phone's keys stand on: your army's, or ink for somebody watching. */
export function PhoneDock({
  children,
  factionCode,
}: {
  children: ReactNode;
  factionCode: string | null;
}) {
  return (
    <VStack
      gap={0}
      xstyle={[
        styles.dock,
        factionCode !== null &&
          styles.ground(factionColorVar(factionCode, "wash"), factionColorVar(factionCode, "text")),
      ]}
    >
      {children}
    </VStack>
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
      {end === null ? null : <Stack xstyle={styles.end}>{end}</Stack>}
      {middle === null ? null : <Stack xstyle={styles.middle}>{middle}</Stack>}
      <Stack xstyle={styles.main}>{main}</Stack>
    </>
  );
}

/** The middle key while something is chosen: let go of it. */
export function DockStopKey({ label, onPress }: { label: string; onPress: () => void }) {
  return (
    <Button
      icon={<Icon icon={IconClose} size="lg" />}
      isIconOnly
      label={label}
      onClick={onPress}
      variant="secondary"
      xstyle={[matchKeyStyles.floating, styles.key]}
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
  onOpen: () => void;
}) {
  const meter = readPowerMeter(entry);
  const ready = readyPowers(entry).at(-1);
  if (meter === null) return null;
  if (entry.activePower !== undefined) {
    const name = powerName(entry, entry.activePower);
    return (
      <Button
        label={`${name} in effect`}
        onClick={onOpen}
        variant="secondary"
        xstyle={[
          styles.key,
          styles.powerOn,
          styles.ground(
            factionColorVar(entry.displayFactionCode, "accent"),
            factionColorVar(entry.displayFactionCode, "on"),
          ),
        ]}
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
      xstyle={[styles.key, styles.power, isReady && styles.powerReady]}
    >
      <VStack align="center" as="span" gap={1}>
        <PowerStars entry={entry} isShort size={isReady ? 16 : 20} />
        {isReady ? <span {...stylex.props(styles.powerWord)}>Power</span> : null}
      </VStack>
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
    <VStack gap={1} role="status" xstyle={styles.armed}>
      <b {...stylex.props(styles.armedName)}>{powerName(entry, level)}</b>
      <Text color="inherit" type="inherit">
        {coPower(entry, level)?.effect}
      </Text>
    </VStack>
  );
}

const styles = stylex.create({
  dock: {
    position: "relative",
    backgroundColor: awbrnVars.ink900,
    color: awbrnVars.textOnInk,
  },
  ground: (ground: string, text: string) => ({
    backgroundColor: ground,
    color: text,
  }),
  end: {
    flexShrink: 0,
    inlineSize: "104px",
  },
  middle: {
    flexShrink: 0,
    inlineSize: { default: "72px", [pageLayout.sidewaysMedia]: "48px" },
  },
  main: {
    flexGrow: 1,
    minInlineSize: 0,
    justifyContent: "center",
  },
  key: {
    inlineSize: "100%",
    minInlineSize: 0,
    blockSize: "56px",
    paddingInline: 0,
    borderRadius: 0,
  },
  power: {
    borderColor: "transparent",
    backgroundColor: "transparent",
    color: "inherit",
  },
  powerReady: {
    borderColor: awbrnVars.mark,
    backgroundColor: awbrnVars.ink900,
    color: awbrnVars.textOnInkStrong,
  },
  powerOn: {
    borderColor: "transparent",
    fontSize: "14px",
    fontStretch: "75%",
    fontWeight: 900,
    lineHeight: 1.05,
    whiteSpace: "normal",
  },
  powerWord: {
    fontSize: "13px",
    fontWeight: 700,
    lineHeight: 1,
  },
  armed: {
    paddingBlockStart: "10px",
    paddingInline: "14px",
    color: awbrnVars.textOnInkStrong,
    fontSize: "15px",
    fontWeight: 600,
    lineHeight: 1.3,
  },
  armedName: {
    fontSize: "24px",
    fontStretch: "112%",
    fontWeight: 900,
    letterSpacing: "-0.01em",
    lineHeight: 1.05,
  },
});
