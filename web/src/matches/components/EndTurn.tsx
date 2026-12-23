import { BottomSheet } from "@astryxdesign/core/BottomSheet";
import { Dialog } from "@astryxdesign/core/Dialog";
import { VStack } from "@astryxdesign/core/Stack";
import { borderVars, colorVars, spacingVars } from "@astryxdesign/core/theme/tokens.stylex";
import * as stylex from "@stylexjs/stylex";
import { useEffect, useEffectEvent, useId, useState, type ReactNode } from "react";
import { flankSize } from "#/matches/components/flank.stylex.ts";
import { awbrnVars } from "#/themes/awbrnTokens.stylex.ts";
import { Button } from "#/ui/Button.tsx";
import { factionColorVar } from "#/ui/faction_colors.ts";
import { overlayMotion } from "#/ui/overlayMotion.ts";
import { useCompactTouch } from "#/ui/useCompactTouch.ts";
import { END_TURN_KEY, pressGuard } from "#/matches/components/dock_settle.ts";
import type { TapGuard } from "#/matches/components/tap_guard.ts";
import { endTurnAnswer } from "#/matches/turn_residue.ts";

/**
 * End turn: a raised key in one fixed place. It sinks flat when it is not yours to press, and turns white when nothing is
 * left to do.
 */
export function EndTurnKey({
  factionCode,
  isDisabled,
  isLoading,
  isQuiet = false,
  isSpent,
  onPress,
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
  size: "flank" | "dock";
  tooltip?: string;
}) {
  const isDock = size === "dock";
  const isLit = isSpent && !isDisabled;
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
      <b {...stylex.props(styles.keyName, isDock && styles.keyNameDock)}>End turn</b>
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
  guard = null,
  isEnding,
  isOpen,
  onConfirm,
  onOpenChange,
  residue,
}: {
  /** The page's {@link TapGuard}. */
  guard?: { current: TapGuard } | null;
  isEnding: boolean;
  isOpen: boolean;
  onConfirm: () => void;
  onOpenChange: (isOpen: boolean) => void;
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
  const [held, setHeld] = useState(residue);
  if (isOpen && held !== residue) setHeld(residue);
  const shown = isOpen ? residue : held;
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
      {shown === null ? null : <b {...stylex.props(styles.residue)}>{shown}</b>}
      <p {...stylex.props(styles.undone)}>This cannot be undone.</p>
    </PaperDialog>
  );
}

const styles = stylex.create({
  residue: {
    fontSize: awbrnVars.text17,
    fontWeight: 750,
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
  keyName: {
    fontSize: { default: "21px", [flankSize.wide]: "27px", [flankSize.side]: "17px" },
    fontStretch: "118%",
    fontWeight: 900,
  },
  keyNameDock: {
    fontSize: "16px",
    fontStretch: "105%",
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
