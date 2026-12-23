import { Text } from "@astryxdesign/core/Text";
import { BottomSheet } from "@astryxdesign/core/BottomSheet";
import { Dialog } from "@astryxdesign/core/Dialog";
import { Heading } from "@astryxdesign/core/Heading";
import { Icon } from "@astryxdesign/core/Icon";
import { HStack, Stack, VStack } from "@astryxdesign/core/Stack";
import {
  colorVars,
  durationVars,
  spacingVars,
  textSizeVars,
  typeScaleVars,
} from "@astryxdesign/core/theme/tokens.stylex";
import * as stylex from "@stylexjs/stylex";
import { use, useId, type ReactNode } from "react";
import { awbrnVars } from "#/themes/awbrnTokens.stylex.ts";
import { armyGround, SheetArmy } from "#/ui/armyGround.ts";
import { pageLayout } from "#/ui/pageLayout.stylex.ts";
import { Button } from "#/ui/Button.tsx";
import { overlayMotion } from "#/ui/overlayMotion.ts";
import { IconClose } from "#/ui/icons.tsx";
import { useCompactTouch } from "#/ui/useCompactTouch.ts";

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
  headStart,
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
  headStart?: ReactNode;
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
  const titleId = useId();
  const army = use(SheetArmy);

  const content = (
    <VStack gap={0} xstyle={army !== null && armyGround.ground(army)}>
      <HStack
        align="center"
        gap={3}
        justify="between"
        xstyle={[styles.head, army !== null && armyGround.head(army)]}
      >
        {head ?? (
          <HStack align="center" gap={2} xstyle={styles.headTitle}>
            {headStart}
            <Heading
              accessibilityLevel={2}
              color="inherit"
              id={titleId}
              level={4}
              xstyle={styles.title}
            >
              {titleContent ?? title}
            </Heading>
          </HStack>
        )}
        {hasCloseKey ? (
          <Button
            icon={<Icon icon={IconClose} />}
            isIconOnly
            label="Close"
            onClick={() => onOpenChange(false)}
            variant="ghost"
            xstyle={styles.close}
          />
        ) : null}
      </HStack>
      <VStack gap={0} xstyle={styles.body}>
        {children}
      </VStack>
      {footer ? (
        <HStack
          align="center"
          gap={2}
          justify="end"
          wrap="wrap"
          xstyle={[styles.footer, isFootStacked && styles.footerStacked]}
        >
          {footer}
        </HStack>
      ) : null}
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
        purpose={purpose}
        xstyle={[
          styles.sheetPanel,
          Boolean(footer) && styles.sheetPanelUnderFooter,
          army !== null && armyGround.panel(army),
          overlayMotion.sheet,
          !isOpen && overlayMotion.sheetLeaving,
        ]}
      >
        {content}
      </BottomSheet>
    );
  }

  return (
    <Dialog
      aria-label={head ? title : undefined}
      aria-labelledby={head ? undefined : titleId}
      isOpen={isOpen}
      onOpenChange={onOpenChange}
      padding={0}
      purpose={purpose}
      width={width}
      xstyle={[overlayMotion.dialog, isOpen && overlayMotion.dialogOpen]}
    >
      {content}
    </Dialog>
  );
}

/** One row of a menu. `children` holds anything under the label. */
export function MenuRow({
  children,
  icon,
  isChosen = false,
  isDisabled = false,
  label,
  onClick,
}: {
  children?: ReactNode;
  /** A drawn icon or a sprite in place of the caret (the chosen caret then hides). */
  icon?: ReactNode;
  isChosen?: boolean;
  isDisabled?: boolean;
  label: ReactNode;
  onClick?: () => void;
}) {
  return (
    <button
      aria-current={isChosen ? "true" : undefined}
      disabled={isDisabled}
      onClick={onClick}
      type="button"
      {...stylex.props(styles.row, isChosen && styles.rowChosen, isDisabled && styles.rowOff)}
    >
      {icon ? (
        <Stack aria-hidden="true" as="span" xstyle={styles.rowIcon}>
          {icon}
        </Stack>
      ) : (
        <Stack aria-hidden="true" as="span" xstyle={[styles.caret, isChosen && styles.caretOn]}>
          <CaretGlyph />
        </Stack>
      )}
      <VStack as="span" gap={1.5} xstyle={styles.rowBody}>
        <Text type="inherit">{label}</Text>
        {children}
      </VStack>
    </button>
  );
}

function CaretGlyph() {
  return (
    <svg fill="currentColor" height="16" viewBox="0 0 16 16" width="16">
      <path d="M5 3l6 5-6 5z" />
    </svg>
  );
}

const styles = stylex.create({
  // The head holds still while a long body scrolls under it, so a sheet's
  // tabs and close key stay in reach.
  head: {
    position: "sticky",
    insetBlockStart: 0,
    zIndex: 2,
    minBlockSize: awbrnVars.sheetHead,
    flexShrink: 0,
    paddingBlock: awbrnVars.spacing2_5,
    paddingInlineStart: awbrnVars.spacing4_5,
    paddingInlineEnd: spacingVars["--spacing-1-5"],
    backgroundColor: awbrnVars.ink900,
    color: awbrnVars.textOnInkStrong,
  },
  // In a bottom sheet the grip sits on the ink head, so the panel is ink and
  // the body lays paper over it.
  sheetPanel: {
    backgroundColor: awbrnVars.ink900,
    [colorVars["--color-background-surface"]]: awbrnVars.ink900,
  },
  // Astryx pads the panel by the home-indicator inset, below the content. Under
  // a footer that band is the foot's, so it runs to the screen's edge; the grip
  // still paints the surface (ink).
  sheetPanelUnderFooter: {
    backgroundColor: awbrnVars.sheet,
  },
  body: {
    backgroundColor: awbrnVars.sheet,
    [colorVars["--color-background-surface"]]: awbrnVars.sheet,
  },
  headTitle: {
    minInlineSize: 0,
  },
  title: {
    minInlineSize: 0,
    fontSize: "24px",
    fontStretch: "125%",
    fontWeight: 900,
    letterSpacing: "-0.025em",
    lineHeight: 1.15,
    overflow: "hidden",
    textOverflow: "ellipsis",
    whiteSpace: "nowrap",
  },
  close: {
    color: "inherit",
  },
  footer: {
    paddingBlock: `${spacingVars["--spacing-1"]} ${spacingVars["--spacing-4"]}`,
    paddingInline: awbrnVars.spacing4_5,
    backgroundColor: awbrnVars.sheet,
  },
  // In DOM order the safe key still comes first, for the keyboard and the
  // focus it opens on.
  footerStacked: {
    flexDirection: "column-reverse",
    alignItems: "stretch",
  },
  row: {
    display: "grid",
    gridTemplateColumns: `${spacingVars["--spacing-5"]} minmax(0, 1fr) auto`,
    alignItems: "center",
    gap: spacingVars["--spacing-2"],
    inlineSize: "100%",
    minBlockSize: {
      default: "48px",
      "@media (pointer: coarse)": "56px",
    },
    paddingBlock: spacingVars["--spacing-2"],
    paddingInline: awbrnVars.spacing4_5,
    borderStyle: "none",
    backgroundColor: {
      default: awbrnVars.sheet,
      ":hover": { default: null, [pageLayout.hoverMedia]: awbrnVars.paperWell },
      ":active": awbrnVars.paperWell,
    },
    color: "inherit",
    fontFamily: awbrnVars.fontUi,
    fontSize: {
      default: typeScaleVars["--text-body-size"],
      "@media (pointer: coarse)": textSizeVars["--font-size-lg"],
    },
    fontWeight: typeScaleVars["--text-label-weight"],
    textAlign: "start",
    cursor: "pointer",
    transitionProperty: "background-color",
    transitionDuration: {
      default: durationVars["--duration-fast"],
      [pageLayout.reducedMotionMedia]: "0s",
    },
    transitionTimingFunction: awbrnVars.easeStep,
  },
  rowChosen: {
    backgroundColor: awbrnVars.markWash,
  },
  rowOff: {
    backgroundColor: awbrnVars.sheet,
    color: awbrnVars.textTertiary,
    cursor: "not-allowed",
  },
  caret: {
    display: "inline-grid",
    placeItems: "center",
    color: awbrnVars.mark,
    opacity: 0,
  },
  caretOn: {
    opacity: 1,
  },
  rowIcon: {
    display: "inline-grid",
    placeItems: "center",
    color: colorVars["--color-text-secondary"],
  },
  rowBody: {
    minInlineSize: 0,
  },
});
