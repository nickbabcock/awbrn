import { Link } from "@tanstack/react-router";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { AnimationsSwitch } from "#/matches/components/AnimationsSwitch.tsx";
import { PushToggle } from "#/players/components/PushToggle.tsx";
import { Button } from "#/ui/Button.tsx";
import { IconFlag } from "#/ui/icons.tsx";
import { MenuRow, ModalSheet } from "#/ui/ModalSheet.tsx";
import { Terms } from "#/ui/Terms.tsx";
import { css } from "#styled/css";

/**
 * What a player can do to the match itself rather than to a unit on it: the
 * map it is on, as a link, the terms said once (`Live 5m +2m`, the funds),
 * Turn alerts, and Resign, asked twice.
 */
export function MatchMenu({
  children,
  canResign,
  clockTerms,
  disabledReason,
  funds,
  hasFog,
  isOpen,
  isResigning,
  mapId,
  mapName,
  onOpenChange,
  onResign,
}: {
  /** The screen's own rows, where it has no other place for them. */
  children?: ReactNode;
  /** A seat still in the match can resign; a spectator or a fallen seat cannot. */
  canResign: boolean;
  /** `Live 5m +2m`. */
  clockTerms: string;
  /** Why Resign cannot be sent right now, when it cannot. */
  disabledReason?: string;
  funds: number;
  hasFog: boolean;
  isOpen: boolean;
  isResigning: boolean;
  mapId: string;
  mapName: string | null;
  onOpenChange: (isOpen: boolean) => void;
  onResign: () => void;
}) {
  const [isConfirming, setIsConfirming] = useState(false);
  const keepPlayingRef = useRef<HTMLButtonElement>(null);
  const resignRowRef = useRef<HTMLElement>(null);
  // Where the keyboard goes once the row it was on is swapped out: the
  // question opens on its safe key, and backing out returns to Resign.
  const focusAfterSwapRef = useRef<"keep" | "resign" | null>(null);

  // A closed menu forgets the question it was asking.
  useEffect(() => {
    if (!isOpen) setIsConfirming(false);
  }, [isOpen]);

  useEffect(() => {
    const target = focusAfterSwapRef.current;
    focusAfterSwapRef.current = null;
    if (target === "keep") keepPlayingRef.current?.focus();
    if (target === "resign") resignRowRef.current?.querySelector("button")?.focus();
  }, [isConfirming]);

  return (
    <ModalSheet
      isOpen={isOpen}
      onOpenChange={onOpenChange}
      title={mapName ?? "Match"}
      titleContent={
        <Link params={{ mapId }} to="/maps/$mapId" className={css(styles.mapLink)}>
          {mapName ?? "The map"}
        </Link>
      }
      width={360}
    >
      <span className={css(styles.terms)}>
        <Terms clock={clockTerms} funds={funds} hasFog={hasFog} />
      </span>
      {/* The switch names itself, and draws nothing where alerts cannot
          work, so its row goes with it. */}
      <span className={css(styles.alerts)}>
        <PushToggle isSignedIn />
      </span>
      {children}
      <AnimationsSwitch />
      {!canResign ? null : isConfirming ? (
        <span className={css(styles.confirm)}>
          <span className={css(styles.confirmText)}>
            <b>Resign?</b> Your army leaves the board. This cannot be undone.
          </span>
          {disabledReason ? <span className={css(styles.reason)}>{disabledReason}</span> : null}
          <span className={css(styles.confirmKeys)}>
            <Button
              label="Keep playing"
              onClick={() => {
                focusAfterSwapRef.current = "resign";
                setIsConfirming(false);
              }}
              ref={keepPlayingRef}
              variant="secondary"
            />
            <Button
              isDisabled={disabledReason !== undefined}
              isLoading={isResigning}
              label="Resign"
              onClick={() => {
                onResign();
                onOpenChange(false);
              }}
              variant="destructive"
            />
          </span>
        </span>
      ) : (
        <span ref={resignRowRef} className={css(styles.resign)}>
          <MenuRow
            icon={<IconFlag size={16} />}
            isDisabled={isResigning}
            label="Resign"
            onClick={() => {
              focusAfterSwapRef.current = "keep";
              setIsConfirming(true);
            }}
          />
        </span>
      )}
    </ModalSheet>
  );
}

const styles = {
  terms: css.raw({
    display: "flex",
    alignItems: "center",
    flexWrap: "wrap",
    gap: "[{spacing.1.5} {spacing.3}]",
    paddingBlock: "3",
    paddingInline: "4.5",
    color: "text.secondary",
  }),
  mapLink: css.raw({
    color: "inherit",
    textDecorationThickness: "2px",
    textUnderlineOffset: "4px",
  }),
  alerts: css.raw({
    flexDirection: "column",
    display: { base: "block", _empty: "none" },
    paddingBlock: "1",
    paddingInline: "4.5",
    fontSize: "15.5",
  }),
  // Under the pointer the row's ground is too light for the red.
  resign: css.raw({
    flexDirection: "column",
    display: "block",
    color: { base: "danger", _hover: "inherit" },
  }),
  confirm: css.raw({ display: "grid", gap: "2.5", padding: "4.5" }),
  confirmText: css.raw({ fontSize: "14", color: "text.secondary" }),
  reason: css.raw({ fontSize: "13", color: "danger" }),
  confirmKeys: css.raw({ display: "flex", justifyContent: "flex-end", gap: "2" }),
};
