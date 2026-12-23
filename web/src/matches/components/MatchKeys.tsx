import { HStack } from "@astryxdesign/core/Stack";
import * as stylex from "@stylexjs/stylex";
import type { ReactNode, Ref } from "react";
import { flankSize } from "#/matches/components/flank.stylex.ts";
import { awbrnVars } from "#/themes/awbrnTokens.stylex.ts";
import { Button } from "#/ui/Button.tsx";
import { pageLayout } from "#/ui/pageLayout.stylex.ts";

/** A keyboard key, where there is a keyboard to press it on. */
export function Kbd({ children }: { children: string }) {
  return (
    <kbd aria-hidden="true" {...stylex.props(styles.kbd)}>
      {children}
    </kbd>
  );
}

/** The one white key on the screen: what comes next. */
export function GoKey({
  count,
  hint,
  isBusy = false,
  label,
  onPress,
  ref,
  xstyle,
}: {
  /** How many are left to go to. */
  count?: number;
  /** The key that does the same, as printed on it. */
  hint?: string;
  isBusy?: boolean;
  label: string;
  onPress: () => void;
  ref?: Ref<HTMLButtonElement>;
  xstyle?: stylex.StyleXStyles;
}) {
  return (
    <Button
      aria-keyshortcuts={hint}
      isLoading={isBusy}
      label={count === undefined ? label : `${label}, ${count} still to act`}
      onClick={onPress}
      ref={ref}
      variant="primary"
      xstyle={[styles.go, xstyle]}
    >
      <HStack align="center" as="span" gap={2}>
        {label}
        {count === undefined ? null : <span {...stylex.props(styles.count)}>{count}</span>}
        {hint ? <Kbd>{hint}</Kbd> : null}
      </HStack>
    </Button>
  );
}

/** A quiet key in the color of the ground it stands on. */
export function OutlineKey({
  icon,
  label,
  onPress,
  xstyle,
}: {
  icon?: ReactNode;
  label: string;
  onPress: () => void;
  xstyle?: stylex.StyleXStyles;
}) {
  return (
    <Button
      icon={icon}
      label={label}
      onClick={onPress}
      variant="secondary"
      xstyle={[matchKeyStyles.outline, xstyle]}
    />
  );
}

export const matchKeyStyles = stylex.create({
  outline: {
    minBlockSize: "44px",
    borderRadius: 0,
    backgroundColor: {
      default: "transparent",
      ":hover:not([aria-disabled='true'])": {
        default: null,
        [pageLayout.hoverMedia]: "color-mix(in srgb, currentColor 14%, transparent)",
      },
      ":active:not([aria-disabled='true'])": "color-mix(in srgb, currentColor 14%, transparent)",
    },
    borderColor: "currentColor",
    color: "inherit",
    fontWeight: 700,
    outlineColor: "currentColor",
  },
  /** An icon with nothing around it, in the bar at a side's head. */
  bare: {
    borderColor: "transparent",
  },
  square: {
    flexShrink: 0,
    inlineSize: "44px",
    minInlineSize: "44px",
    paddingInline: 0,
  },
  /** A key over the board: ink with a light edge, so it reads on any terrain. */
  floating: {
    pointerEvents: "auto",
    backgroundColor: awbrnVars.ink900,
    borderColor: awbrnVars.mark,
    color: awbrnVars.textOnInkStrong,
  },
  /** Pressed: the ground and the edge change places. */
  pressed: {
    backgroundColor: awbrnVars.mark,
    color: awbrnVars.ink900,
  },
});

const styles = stylex.create({
  kbd: {
    display: { default: "inline-block", [pageLayout.coarseMedia]: "none" },
    flexShrink: 0,
    paddingBlock: "2px",
    paddingInline: "5px",
    borderColor: "currentColor",
    borderStyle: "solid",
    borderWidth: "2px",
    fontFamily: "inherit",
    fontSize: "12px",
    fontStretch: "100%",
    fontWeight: 700,
    letterSpacing: 0,
    lineHeight: 1,
  },
  count: {
    fontSize: "26px",
    fontStretch: "62%",
    fontVariantNumeric: "tabular-nums",
    fontWeight: 900,
    lineHeight: 0.8,
  },
  go: {
    flexShrink: 0,
    inlineSize: "100%",
    paddingInline: "6px",
    minBlockSize: { default: "52px", [flankSize.wide]: "62px" },
    fontSize: { default: "19px", [flankSize.wide]: "24px", [flankSize.side]: "17px" },
    fontStretch: {
      default: "112%",
      "@container flank (width < 230px)": "100%",
      // The dock's key shares a phone's narrow side with the one that cancels.
      [pageLayout.sidewaysMedia]: "80%",
    },
    fontWeight: 850,
  },
});
