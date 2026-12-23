import { BottomSheet } from "@astryxdesign/core/BottomSheet";
import { Dialog } from "@astryxdesign/core/Dialog";
import { HStack, VStack } from "@astryxdesign/core/Stack";
import { borderVars, colorVars, spacingVars } from "@astryxdesign/core/theme/tokens.stylex";
import * as stylex from "@stylexjs/stylex";
import { useEffect, useEffectEvent, useId, useState, type ReactNode } from "react";
import { UiSprite } from "#/components/UiSprite.tsx";
import { infantrySpriteStyle } from "#/components/game_sprites.ts";
import { flankSize } from "#/matches/components/flank.stylex.ts";
import { awbrnVars } from "#/themes/awbrnTokens.stylex.ts";
import { Button } from "#/ui/Button.tsx";
import { factionColorVar } from "#/ui/faction_colors.ts";
import { figureStyles } from "#/ui/Figure.tsx";
import { overlayMotion } from "#/ui/overlayMotion.ts";
import { useCompactTouch } from "#/ui/useCompactTouch.ts";
import type { TurnReadinessChanged } from "#/wasm/awbrn_wasm.js";
import { END_TURN_KEY, pressGuard } from "#/matches/components/dock_settle.ts";
import type { TapGuard } from "#/matches/components/tap_guard.ts";
import { endTurnAnswer } from "#/matches/turn_residue.ts";

/** What ending the turn leaves: idle units, bases that can still build, a power. */
function residueLabel(readiness: TurnReadinessChanged, isPowerReady: boolean): string {
  const parts: string[] = [];
  if (readiness.idle.length > 0) {
    parts.push(`${readiness.idle.length} ${readiness.idle.length === 1 ? "unit" : "units"} idle`);
  }
  if (readiness.freeSites > 0) {
    parts.push(`${readiness.freeSites} ${readiness.freeSites === 1 ? "base" : "bases"} can build`);
  }
  if (isPowerReady) parts.push("CO power ready");
  return parts.join(", ");
}

/** The residue as sprites and counts: `[infantry] 2 [base] 1 [POWER]`. */
function TurnResidue({
  factionCode,
  isPowerReady = false,
  readiness,
}: {
  factionCode: string;
  isPowerReady?: boolean;
  readiness: TurnReadinessChanged;
}) {
  const infantry = infantrySpriteStyle(factionCode);
  return (
    <HStack
      as="span"
      aria-label={residueLabel(readiness, isPowerReady)}
      role="img"
      xstyle={styles.residue}
    >
      {readiness.idle.length > 0 ? (
        <HStack as="span" xstyle={styles.residueItem}>
          {/* Raw span: an inline atlas crop, which no Astryx component takes. */}
          <span aria-hidden="true" style={infantry ?? undefined} {...stylex.props(styles.sprite)} />
          <b {...stylex.props(figureStyles.figure, styles.count)}>{readiness.idle.length}</b>
        </HStack>
      ) : null}
      {readiness.freeSites > 0 ? (
        <HStack as="span" xstyle={styles.residueItem}>
          <UiSprite name="BuildingsCaptured.png" scale={2} />
          <b {...stylex.props(figureStyles.figure, styles.count)}>{readiness.freeSites}</b>
        </HStack>
      ) : null}
      {isPowerReady ? <UiSprite name="NormalPower.png" /> : null}
    </HStack>
  );
}

/** What is left, on the key: `7 units, 4 bases left`. */
function leftLabel({ freeSites, idle }: TurnReadinessChanged): string | null {
  const count = (many: number, one: string) => `${many} ${many === 1 ? one : `${one}s`}`;
  const parts = [
    idle.length > 0 ? count(idle.length, "unit") : null,
    freeSites > 0 ? count(freeSites, "base") : null,
  ].filter((part) => part !== null);
  return parts.length === 0 ? null : `${parts.join(", ")} left`;
}

/**
 * End turn: a raised key in one fixed place. It says what ending leaves,
 * sinks flat when it is not yours to press, and turns white when nothing is
 * left to do.
 */
export function EndTurnKey({
  factionCode,
  isDisabled,
  isLoading,
  isQuiet = false,
  isSpent,
  onPress,
  readiness,
  size,
  tooltip,
}: {
  factionCode: string;
  isDisabled: boolean;
  isLoading: boolean;
  /** Another key has the player's eye, such as Fire: this one steps back. */
  isQuiet?: boolean;
  isSpent: boolean;
  onPress: () => void;
  readiness: TurnReadinessChanged | undefined;
  size: "flank" | "dock";
  tooltip?: string;
}) {
  const isDock = size === "dock";
  const isLit = isSpent && !isDisabled;
  const left =
    readiness === undefined
      ? null
      : !isDock
        ? leftLabel(readiness)
        : readiness.idle.length > 0
          ? `${readiness.idle.length} to act`
          : null;
  return (
    <Button
      {...{ [END_TURN_KEY]: "" }}
      isDisabled={isDisabled}
      isLoading={isLoading}
      label="End turn"
      onClick={onPress}
      tooltip={tooltip}
      variant="secondary"
      xstyle={[
        styles.key,
        styles.keyColors(
          factionColorVar(factionCode, "soft"),
          factionColorVar(factionCode, "text"),
        ),
        isQuiet && styles.keyQuiet,
        isLit && styles.keyLit,
        isDisabled && styles.keyOff,
        isDock && styles.keyDock,
      ]}
    >
      <VStack as="span" gap={0} xstyle={styles.keyBody}>
        <b {...stylex.props(styles.keyName, isDock && styles.keyNameDock)}>End turn</b>
        {left === null || isLit ? null : <span {...stylex.props(styles.keyLeft)}>{left}</span>}
      </VStack>
    </Button>
  );
}

/**
 * A paper dialog (desktop) or a hugging bottom sheet (phone). A confirmation
 * opens on its safe key: mark that key `data-autofocus`.
 */
export function PaperDialog({
  children,
  footer,
  headEnd,
  headStart,
  isFootStacked = false,
  isOpen,
  onOpenChange,
  title,
}: {
  children?: ReactNode;
  footer: ReactNode;
  headEnd?: ReactNode;
  headStart?: ReactNode;
  /** The foot's keys one over the other, the first of them last, across the foot. */
  isFootStacked?: boolean;
  isOpen: boolean;
  onOpenChange: (isOpen: boolean) => void;
  title: string;
}) {
  const isCompactTouch = useCompactTouch();
  const titleId = useId();
  const content = (
    <VStack xstyle={styles.dialog}>
      <header {...stylex.props(styles.dialogHead)}>
        {headStart}
        <h2 id={titleId} {...stylex.props(styles.dialogTitle)}>
          {title}
        </h2>
        {headEnd}
      </header>
      {children ? <VStack xstyle={styles.dialogBody}>{children}</VStack> : null}
      <footer {...stylex.props(styles.dialogFoot, isFootStacked && styles.dialogFootStacked)}>
        {footer}
      </footer>
    </VStack>
  );

  if (isCompactTouch) {
    return (
      <BottomSheet
        height="hug"
        isOpen={isOpen}
        label={title}
        onOpenChange={onOpenChange}
        padding={0}
        purpose="info"
        xstyle={[styles.sheetPanel, overlayMotion.sheet, !isOpen && overlayMotion.sheetLeaving]}
      >
        {content}
      </BottomSheet>
    );
  }
  return (
    <Dialog
      aria-labelledby={titleId}
      isOpen={isOpen}
      onOpenChange={onOpenChange}
      padding={0}
      purpose="info"
      width={420}
      xstyle={[overlayMotion.dialog, isOpen && overlayMotion.dialogOpen]}
    >
      {content}
    </Dialog>
  );
}

export function EndTurnDialog({
  factionCode,
  guard = null,
  isEnding,
  isOpen,
  isPowerReady,
  onConfirm,
  onOpenChange,
  readiness,
  residue,
}: {
  factionCode: string;
  /** The page's {@link TapGuard}. */
  guard?: { current: TapGuard } | null;
  isEnding: boolean;
  isOpen: boolean;
  isPowerReady: boolean;
  onConfirm: () => void;
  onOpenChange: (isOpen: boolean) => void;
  readiness: TurnReadinessChanged | undefined;
  /** What ending the turn leaves, said in words (`describeTurnResidue`), or null for nothing. */
  residue: string | null;
}) {
  // On a phone the question rises over the key that asked it: "Keep playing"
  // is the one under the thumb.
  const isCompactTouch = useCompactTouch();
  const answer = useEffectEvent((event: KeyboardEvent) => {
    const does = endTurnAnswer(event, isEnding);
    if (does === "ignore") return;
    event.preventDefault();
    event.stopPropagation();
    if (does === "confirm") onConfirm();
  });
  useEffect(() => {
    if (!isOpen) return;
    const down = (event: KeyboardEvent) => answer(event);
    window.addEventListener("keydown", down, { capture: true });
    return () => window.removeEventListener("keydown", down, { capture: true });
  }, [isOpen]);
  // What the dialog says is held from the moment it is answered: the turn it
  // ends passes on while it leaves, and the next army's residue would show in
  // it as it goes.
  const live: Shown = { factionCode, isPowerReady, readiness, residue };
  const [held, setHeld] = useState(live);
  if (isOpen && !sameShown(held, live)) setHeld(live);
  const shown = isOpen ? live : held;
  return (
    <PaperDialog
      footer={
        <>
          <Button
            data-autofocus
            label="Keep playing"
            onClick={(event) => {
              if (guard !== null) pressGuard(guard, "keepPlaying", event);
              onOpenChange(false);
            }}
            variant="secondary"
            xstyle={isCompactTouch && styles.underThumb}
          />
          <Button
            isLoading={isEnding}
            label="End turn"
            onClick={(event) => {
              if (guard !== null && pressGuard(guard, "questionEndTurn", event) !== "act") {
                return;
              }
              onConfirm();
            }}
            variant="primary"
            xstyle={isCompactTouch && styles.overThumb}
          />
        </>
      }
      isFootStacked={isCompactTouch}
      isOpen={isOpen}
      onOpenChange={onOpenChange}
      title="End your turn?"
    >
      {shown.readiness ? (
        <TurnResidue
          factionCode={shown.factionCode}
          isPowerReady={shown.isPowerReady}
          readiness={shown.readiness}
        />
      ) : null}
      <p {...stylex.props(styles.undone)}>
        {shown.residue ?? "Nothing is left to do this turn. Ending the turn cannot be undone."}
      </p>
    </PaperDialog>
  );
}

/** What the dialog shows of the turn it would end. */
interface Shown {
  factionCode: string;
  isPowerReady: boolean;
  readiness?: TurnReadinessChanged;
  residue: string | null;
}

function sameShown(a: Shown, b: Shown): boolean {
  return (
    a.factionCode === b.factionCode &&
    a.isPowerReady === b.isPowerReady &&
    a.readiness === b.readiness &&
    a.residue === b.residue
  );
}

const styles = stylex.create({
  residue: {
    display: "inline-flex",
    alignItems: "center",
    gap: awbrnVars.spacing3_5,
    fontSize: awbrnVars.text17,
  },
  residueItem: {
    display: "inline-flex",
    alignItems: "center",
    gap: spacingVars["--spacing-1"],
  },
  sprite: {
    display: "inline-block",
    flexShrink: 0,
  },
  count: {
    fontSize: "inherit",
    fontWeight: 600,
  },
  key: {
    flexShrink: 0,
    inlineSize: "100%",
    minBlockSize: { default: "58px", [flankSize.wide]: "70px", [flankSize.side]: "52px" },
    paddingBlock: "0 5px",
    borderRadius: 0,
    transform: { default: null, ":active:not([aria-disabled='true'])": "translateY(4px)" },
  },
  keyColors: (ground: string, edge: string) => ({
    backgroundColor: {
      default: ground,
      ":hover:not([aria-disabled='true'])": `color-mix(in oklab, ${ground}, white 10%)`,
    },
    borderColor: edge,
    boxShadow: { default: `inset 0 -5px 0 ${edge}`, ":active": "none" },
    color: awbrnVars.textOnInkStrong,
  }),
  keyLit: {
    borderColor: awbrnVars.mark,
    backgroundColor: awbrnVars.mark,
    boxShadow: { default: `inset 0 -5px 0 ${awbrnVars.ink300}`, ":active": "none" },
    color: awbrnVars.ink900,
  },
  // Not yours to press: flat in the ground.
  keyQuiet: {
    borderColor: "transparent",
    backgroundColor: "rgb(0 0 0 / 0.28)",
    boxShadow: "none",
  },
  keyOff: {
    paddingBlock: 0,
    borderColor: "transparent",
    backgroundColor: "rgb(0 0 0 / 0.27)",
    boxShadow: "none",
    opacity: 0.75,
  },
  keyDock: {
    minBlockSize: 0,
    blockSize: "56px",
    paddingInline: 0,
  },
  keyBody: {
    alignItems: "center",
    lineHeight: 1.15,
  },
  keyName: {
    fontSize: { default: "18px", [flankSize.wide]: "24px", [flankSize.side]: "16px" },
    fontStretch: "118%",
    fontWeight: 900,
  },
  keyNameDock: {
    fontSize: "15px",
    fontStretch: "105%",
  },
  keyLeft: {
    fontSize: { default: "12.5px", [flankSize.wide]: "15px" },
    fontWeight: 650,
  },
  dialog: {
    display: "grid",
    backgroundColor: awbrnVars.sheet,
    color: colorVars["--color-text-primary"],
  },
  dialogHead: {
    display: "flex",
    alignItems: "center",
    gap: awbrnVars.spacing3_5,
    paddingBlock: `${spacingVars["--spacing-5"]} ${spacingVars["--spacing-2"]}`,
    paddingInline: "22px",
  },
  dialogTitle: {
    flexGrow: 1,
    margin: 0,
    fontSize: awbrnVars.textTitle,
    fontStretch: "125%",
    fontWeight: 900,
    lineHeight: 1.05,
    letterSpacing: "-0.025em",
  },
  dialogBody: {
    display: "grid",
    gap: awbrnVars.spacing2_5,
    paddingBlock: `${spacingVars["--spacing-2"]} ${awbrnVars.spacing4_5}`,
    paddingInline: "22px",
  },
  // Astryx pads the panel by the home-indicator inset, under the paper foot.
  sheetPanel: {
    backgroundColor: awbrnVars.paper,
  },
  dialogFoot: {
    display: "flex",
    justifyContent: "flex-end",
    flexWrap: "wrap",
    gap: awbrnVars.spacing2_5,
    paddingBlock: awbrnVars.spacing3_5,
    paddingInline: "22px",
    borderBlockStartColor: awbrnVars.rule,
    borderBlockStartStyle: "solid",
    borderBlockStartWidth: borderVars["--border-width"],
    backgroundColor: awbrnVars.paper,
  },
  // The foot's keys one over the other, the first last: in DOM order the
  // safe key still comes first, for the keyboard and the focus it opens on.
  dialogFootStacked: {
    flexDirection: "column-reverse",
    alignItems: "stretch",
  },
  underThumb: {
    inlineSize: "100%",
    blockSize: "52px",
  },
  overThumb: {
    inlineSize: "100%",
  },
  undone: {
    margin: 0,
    color: colorVars["--color-text-secondary"],
    fontSize: awbrnVars.text14,
  },
});
