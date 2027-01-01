import { useEffect, useEffectEvent, useState } from "react";
import { Button } from "#/ui/Button.tsx";
import { ModalSheet } from "#/ui/ModalSheet.tsx";
import { useCompactTouch } from "#/ui/useCompactTouch.ts";
import { END_TURN_KEY, pressGuard } from "#/matches/components/dock_settle.ts";
import type { TapGuard } from "#/matches/components/tap_guard.ts";
import { endTurnAnswer } from "#/matches/turn_residue.ts";
import { css } from "#styled/css";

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
      data-army={factionCode}
      {...{ [END_TURN_KEY]: "" }}
      isDisabled={isDisabled}
      isLoading={isLoading}
      label="End turn"
      onClick={onPress}
      tooltip={tooltip}
      variant="secondary"
      css={css.raw(
        styles.key,
        {
          backgroundColor: {
            base: "army.soft",
            _hover: "[color-mix(in oklab, {colors.army.soft}, white 10%)]",
            _active: "army.soft",
          },
          borderColor: "army.text",
          boxShadow: { base: "inset 0 -5px 0 {colors.army.text}", _active: "none" },
          color: "text",
        },
        isQuiet && styles.keyQuiet,
        isLit && styles.keyLit,
        isDisabled && styles.keyOff,
        isDock && styles.keyDock,
      )}
    >
      <b className={css(styles.keyName, isDock && styles.keyNameDock)}>End turn</b>
    </Button>
  );
}

export function EndTurnDialog({
  guard,
  isEnding,
  isOpen,
  onConfirm,
  onOpenChange,
  residue,
}: {
  /** The page's {@link TapGuard}. */
  guard: { current: TapGuard };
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
    <ModalSheet
      footer={
        <>
          <Button
            data-autofocus
            label="Keep playing"
            onClick={(event) => {
              pressGuard(guard, "keepPlaying", event);
              onOpenChange(false);
            }}
            variant="secondary"
            css={css.raw(isCompactTouch && styles.underThumb)}
          />
          <Button
            isLoading={isEnding}
            label="End turn"
            onClick={(event) => {
              if (pressGuard(guard, "questionEndTurn", event) === "act") onConfirm();
            }}
            variant="primary"
            css={css.raw(isCompactTouch && styles.overThumb)}
          />
        </>
      }
      hasCloseKey={false}
      isFootStacked={isCompactTouch}
      isOpen={isOpen}
      onOpenChange={onOpenChange}
      title="End your turn?"
    >
      {shown === null ? null : (
        <div className={css(styles.question)}>
          <b className={css(styles.residue)}>{shown}</b>
        </div>
      )}
    </ModalSheet>
  );
}

const styles = {
  residue: css.raw({ fontSize: "17", fontWeight: "750" }),
  key: css.raw({
    flexShrink: "0",
    inlineSize: "100%",
    minBlockSize: { base: "58px", _flankWide: "70px", _flankSide: "52px" },
    paddingBlock: "[0 5px]",
    // White to dark has no readable halfway: it changes at once.
    transitionProperty: "none",
    // The spinner stands clear of the name, which keeps its place.
    "& svg": {
      position: "absolute",
      insetInlineStart: "3",
      insetBlockStart: "[calc(50% - 0.5em)]",
    },
    transform: {
      _active: "translateY(4px)",
      _canHover: { _active: "translateY(4px)" },
      _reducedMotion: { _active: "translateY(4px)" },
    },
  }),
  keyLit: css.raw({
    borderColor: "mark",
    backgroundColor: { base: "mark", _hover: "mark", _active: "mark" },
    boxShadow: { base: "inset 0 -5px 0 {colors.ink.300}", _active: "none" },
    color: "ink.900",
  }),
  // Not yours to press: flat in the ground.
  keyQuiet: css.raw({
    borderColor: "transparent",
    backgroundColor: {
      base: "[rgb(0 0 0 / 0.28)]",
      _hover: "[rgb(0 0 0 / 0.28)]",
      _active: "[rgb(0 0 0 / 0.28)]",
    },
    boxShadow: { base: "none", _active: "none" },
  }),
  keyOff: css.raw({
    borderColor: "transparent",
    backgroundColor: {
      base: "[rgb(0 0 0 / 0.27)]",
      _hover: "[rgb(0 0 0 / 0.27)]",
      _active: "[rgb(0 0 0 / 0.27)]",
    },
    boxShadow: { base: "none", _active: "none" },
    opacity: { base: "0.75", _disabled: "0.75" },
  }),
  keyDock: css.raw({
    minBlockSize: { base: "0", _flankWide: "0", _flankSide: "0" },
    blockSize: { base: "56px", _coarse: "56px" },
    paddingInline: "0",
  }),
  keyName: css.raw({
    display: "block",
    fontSize: { base: "[21px]", _flankWide: "[27px]", _flankSide: "17" },
    fontStretch: "118%",
    fontWeight: "900",
  }),
  keyNameDock: css.raw({
    fontSize: { base: "16", _flankWide: "16", _flankSide: "16" },
    fontStretch: "105%",
  }),
  question: css.raw({ display: "flex", flexDirection: "column", gap: "2.5", padding: "4.5" }),
  underThumb: css.raw({ inlineSize: "100%", blockSize: { base: "52px", _coarse: "52px" } }),
  overThumb: css.raw({ inlineSize: "100%" }),
};
