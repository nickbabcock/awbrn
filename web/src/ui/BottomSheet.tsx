import { Drawer } from "@ark-ui/react/drawer";
import { use, type ReactNode } from "react";
import { armyHead, SheetArmy } from "#/ui/army.ts";
import { useBackCloses } from "#/ui/useBackCloses.ts";
import { Layer } from "#/ui/Layer.tsx";
import { css } from "#styled/css";
import type { SystemStyleObject } from "#styled/types";

/** A panel on the bottom edge of a phone. A finger pulls it down by its grip. */
export function BottomSheet({
  children,
  css: override,
  isDismissable = true,
  isOpen,
  label,
  onOpenChange,
}: {
  children: ReactNode;
  css?: SystemStyleObject;
  /** False leaves its own keys, and Escape, as the ways out. */
  isDismissable?: boolean;
  isOpen: boolean;
  label: string;
  onOpenChange: (isOpen: boolean) => void;
}) {
  const armyCode = use(SheetArmy) ?? undefined;
  useBackCloses(isOpen, () => onOpenChange(false));
  return (
    <Drawer.Root
      closeOnInteractOutside={isDismissable}
      lazyMount
      onOpenChange={({ open }) => onOpenChange(open)}
      open={isOpen}
      unmountOnExit
    >
      <Layer>
        <Drawer.Backdrop className={css(scrim, styles.scrim)} />
        <Drawer.Positioner className={css(styles.positioner)}>
          <Drawer.Content
            aria-label={label}
            className={css(
              styles.sheet,
              armyCode !== undefined && { backgroundColor: "army.wash" },
              override,
            )}
            data-army={armyCode}
            draggable={isDismissable}
          >
            {isDismissable ? (
              // The grip stands on the head's color.
              <Drawer.Grabber className={css(styles.grip, armyCode !== undefined && armyHead)}>
                <Drawer.GrabberIndicator className={css(styles.gripBar)} />
              </Drawer.Grabber>
            ) : null}
            {children}
          </Drawer.Content>
        </Drawer.Positioner>
      </Layer>
    </Drawer.Root>
  );
}

/** Dims the page under a dialog. */
export const scrim = css.raw({
  position: "fixed",
  inset: "0",
  zIndex: "50",
  backgroundColor: "scrim",
  animationDuration: { base: "120ms", _closed: "90ms" },
  animationName: {
    _open: "appear",
    _closed: "vanish",
    _reducedMotion: { _open: "none", _closed: "none" },
  },
  animationTimingFunction: "step",
});

const styles = {
  // The scrim keeps the sheet's time, and thins as a finger pulls the sheet down.
  scrim: css.raw({
    opacity: "calc(1 - var(--drawer-swipe-progress, 0))",
    animationDuration: { base: "240ms", _closed: "160ms" },
    animationTimingFunction: "[linear]",
  }),
  positioner: css.raw({
    position: "fixed",
    inset: "0",
    zIndex: "50",
    display: "flex",
    alignItems: "flex-end",
    justifyContent: "center",
  }),
  // It travels too far to step: it glides up and settles, and leaves faster
  // than it came. The transition is a pull let go.
  sheet: css.raw({
    display: "flex",
    flexDirection: "column",
    inlineSize: "100%",
    maxBlockSize: "92dvh",
    paddingBlockEnd: "[env(safe-area-inset-bottom, 0px)]",
    backgroundColor: "sheet",
    boxShadow: "{shadows.float}",
    color: "text",
    outlineStyle: "none",
    animationDuration: { base: "240ms", _closed: "160ms" },
    animationName: {
      _open: "rise",
      _closed: "sink",
      _reducedMotion: { _open: "none", _closed: "none" },
    },
    animationTimingFunction: {
      base: "[cubic-bezier(0.32, 0.72, 0, 1)]",
      _closed: "[cubic-bezier(0.4, 0, 1, 1)]",
    },
    transitionProperty: "transform",
    transitionDuration: { base: "240ms", _reducedMotion: "0s" },
    transitionTimingFunction: "[cubic-bezier(0.32, 0.72, 0, 1)]",
  }),
  grip: css.raw({
    display: "grid",
    placeItems: "center",
    flexShrink: "0",
    blockSize: "24px",
    backgroundColor: "ink.900",
  }),
  gripBar: css.raw({ inlineSize: "52px", blockSize: "4px", backgroundColor: "rule" }),
};
