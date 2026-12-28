import { Dialog } from "@ark-ui/react/dialog";
import { use, type ReactNode } from "react";
import { armyGround, armyHead, SheetArmy } from "#/ui/army.ts";
import { BottomSheet, scrim } from "#/ui/BottomSheet.tsx";
import { Button } from "#/ui/Button.tsx";
import { IconClose } from "#/ui/icons.tsx";
import { useCompactTouch } from "#/ui/useCompactTouch.ts";
import { Layer } from "#/ui/Layer.tsx";
import { useBackCloses } from "#/ui/useBackCloses.ts";
import { css } from "#styled/css";

/**
 * A dialog on desktop and a bottom sheet on a compact touch screen. A
 * confirmation opens on its safe key: mark that key
 * `data-autofocus`.
 */
export function ModalSheet({
  children,
  footer,
  hasCloseKey = true,
  head,
  isFootStacked = false,
  isOpen,
  onOpenChange,
  purpose = "info",
  title,
  titleContent,
  width = 420,
}: {
  children: ReactNode;
  footer?: ReactNode;
  hasCloseKey?: boolean;
  /** Drawn in place of the heading, as tabs are; `title` stays the sheet's name. */
  head?: ReactNode;
  /** The foot's keys one over the other, the first of them last, across the foot. */
  isFootStacked?: boolean;
  isOpen: boolean;
  onOpenChange: (isOpen: boolean) => void;
  /** `form` blocks light dismiss. */
  purpose?: "info" | "form";
  title: string;
  /** Drawn in place of the title, as when the title is a link; `title` still names the sheet. */
  titleContent?: ReactNode;
  width?: number;
}) {
  const isCompactTouch = useCompactTouch();
  const armyCode = use(SheetArmy) ?? undefined;
  const isDismissable = purpose === "info";

  // A bottom sheet closes itself.
  useBackCloses(isOpen && !isCompactTouch, () => onOpenChange(false));

  const content = (
    <div
      className={css(styles.scroller, armyCode !== undefined && armyGround)}
      data-army={armyCode}
    >
      <div className={css(styles.head, armyCode !== undefined && armyHead)}>
        {head ?? <h2 className={css(styles.title)}>{titleContent ?? title}</h2>}
        {hasCloseKey ? (
          <Button
            css={css.raw({ color: "inherit" })}
            icon={<IconClose />}
            isIconOnly
            label="Close"
            onClick={() => onOpenChange(false)}
            variant="ghost"
          />
        ) : null}
      </div>
      <div className={css({ backgroundColor: "sheet" })}>{children}</div>
      {footer ? (
        <div className={css(styles.footer, isFootStacked && styles.footerStacked)}>{footer}</div>
      ) : null}
    </div>
  );

  if (isCompactTouch) {
    return (
      <BottomSheet
        isDismissable={isDismissable}
        isOpen={isOpen}
        label={title}
        onOpenChange={onOpenChange}
      >
        {content}
      </BottomSheet>
    );
  }

  return (
    <Dialog.Root
      closeOnInteractOutside={isDismissable}
      lazyMount
      onOpenChange={({ open }) => onOpenChange(open)}
      open={isOpen}
      unmountOnExit
    >
      <Layer>
        <Dialog.Backdrop className={css(scrim)} />
        <Dialog.Positioner className={css(styles.positioner)}>
          <Dialog.Content
            aria-label={title}
            className={css(styles.dialog)}
            style={{ inlineSize: width }}
          >
            {content}
          </Dialog.Content>
        </Dialog.Positioner>
      </Layer>
    </Dialog.Root>
  );
}

/** One row of a menu. */
export function MenuRow({
  icon,
  isDisabled = false,
  label,
  onClick,
}: {
  icon: ReactNode;
  isDisabled?: boolean;
  label: string;
  onClick?: () => void;
}) {
  return (
    <button
      disabled={isDisabled}
      onClick={onClick}
      type="button"
      className={css(styles.row, isDisabled && styles.rowOff)}
    >
      <span aria-hidden="true" className={css(styles.rowIcon)}>
        {icon}
      </span>
      <span>{label}</span>
    </button>
  );
}

const styles = {
  positioner: css.raw({
    position: "fixed",
    inset: "0",
    zIndex: "50",
    display: "grid",
    placeItems: "center",
  }),
  dialog: css.raw({
    display: "flex",
    flexDirection: "column",
    minInlineSize: "0",
    maxInlineSize: "calc(100vw - 32px)",
    maxBlockSize: "calc(100dvh - 32px)",
    backgroundColor: "sheet",
    boxShadow: "{shadows.float}",
    color: "text",
    outlineStyle: "none",
    animationDuration: { base: "120ms", _closed: "90ms" },
    animationName: {
      _open: "appear",
      _closed: "vanish",
      _reducedMotion: { _open: "none", _closed: "none" },
    },
    animationTimingFunction: "step",
  }),
  scroller: css.raw({ minBlockSize: "0", overflowY: "auto", overscrollBehavior: "contain" }),
  // The head holds still while a long body scrolls under it, so a sheet's
  // tabs and close key stay in reach.
  head: css.raw({
    position: "sticky",
    insetBlockStart: "0",
    zIndex: "2",
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    gap: "3",
    minBlockSize: "{sizes.sheetHead}",
    paddingBlock: "2.5",
    paddingInlineStart: "4.5",
    paddingInlineEnd: "1.5",
    backgroundColor: "ink.900",
    color: "text",
  }),
  title: css.raw({
    minInlineSize: "0",
    margin: "0",
    color: "inherit",
    fontSize: "24",
    fontStretch: "125%",
    fontWeight: "900",
    letterSpacing: "-0.025em",
    lineHeight: "1.15",
    overflow: "hidden",
    textOverflow: "ellipsis",
    whiteSpace: "nowrap",
  }),
  footer: css.raw({
    display: "flex",
    flexWrap: "wrap",
    alignItems: "center",
    justifyContent: "flex-end",
    gap: "2",
    paddingBlockStart: "1",
    paddingBlockEnd: "4",
    paddingInline: "4.5",
    backgroundColor: "sheet",
  }),
  // In DOM order the safe key still comes first, for the keyboard and the
  // focus it opens on.
  footerStacked: css.raw({ flexDirection: "column-reverse", alignItems: "stretch" }),
  row: css.raw({
    display: "grid",
    gridTemplateColumns: "20px minmax(0, 1fr) auto",
    alignItems: "center",
    gap: "2",
    inlineSize: "100%",
    minBlockSize: { base: "48px", _coarse: "56px" },
    paddingBlock: "2",
    paddingInline: "4.5",
    borderStyle: "none",
    backgroundColor: { base: "sheet", _hover: "paper.well", _active: "paper.well" },
    color: "inherit",
    fontSize: { base: "15", _coarse: "18" },
    fontWeight: "650",
    textAlign: "start",
    cursor: "pointer",
    transitionProperty: "background-color",
    transitionDuration: { base: "90ms", _reducedMotion: "0s" },
    transitionTimingFunction: "step",
  }),
  rowOff: css.raw({
    backgroundColor: { base: "sheet", _hover: "sheet", _active: "sheet" },
    color: "text.tertiary",
    cursor: "not-allowed",
  }),
  rowIcon: css.raw({ display: "inline-grid", placeItems: "center", color: "text.secondary" }),
};
