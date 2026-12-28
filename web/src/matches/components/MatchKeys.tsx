import type { Ref } from "react";
import { Button } from "#/ui/Button.tsx";
import { css } from "#styled/css";
import { HStack } from "#styled/jsx";

/** A keyboard key, where there is a keyboard to press it on. */
export function Kbd({ children }: { children: string }) {
  return (
    <kbd aria-hidden="true" className={css(styles.kbd)}>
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
}: {
  /** How many are left to go to. */
  count?: number;
  /** The key that does the same, as printed on it. */
  hint?: string;
  isBusy?: boolean;
  label: string;
  onPress: () => void;
  ref?: Ref<HTMLButtonElement>;
}) {
  return (
    <Button
      aria-keyshortcuts={hint}
      isLoading={isBusy}
      label={count === undefined ? label : `${label}, ${count} still to act`}
      onClick={onPress}
      ref={ref}
      variant="primary"
      css={styles.go}
    >
      <HStack align="center" gap="2" as="span">
        {label}
        {count === undefined ? null : <span className={css(styles.count)}>{count}</span>}
        {hint ? <Kbd>{hint}</Kbd> : null}
      </HStack>
    </Button>
  );
}

export const matchKeyStyles = {
  /** An icon with nothing around it, in the bar at a side's head. */
  bare: css.raw({ borderColor: "transparent" }),
  square: css.raw({
    flexShrink: "0",
    inlineSize: "44px",
    minInlineSize: "44px",
    paddingInline: "0",
  }),
  /** A key over the board: ink with a light edge, so it reads on any terrain. */
  floating: css.raw({
    pointerEvents: "auto",
    backgroundColor: { base: "ink.900", _hover: "ink.900", _active: "ink.900" },
    borderColor: "mark",
    color: "text",
  }),
  /** Pressed: the ground and the edge change places. */
  pressed: css.raw({
    backgroundColor: { base: "mark", _hover: "mark", _active: "mark" },
    color: "ink.900",
  }),
};

const styles = {
  kbd: css.raw({
    display: { base: "inline-block", _coarse: "none" },
    flexShrink: "0",
    paddingBlock: "0.5",
    paddingInline: "[5px]",
    borderColor: "currentColor",
    borderStyle: "solid",
    borderWidth: "2px",
    fontSize: "12",
    fontStretch: "100%",
    fontWeight: "700",
    letterSpacing: "0",
    lineHeight: "1",
  }),
  count: css.raw({
    fontSize: "26",
    fontStretch: "62%",
    fontVariantNumeric: "tabular-nums",
    fontWeight: "900",
    lineHeight: "0.8",
  }),
  go: css.raw({
    flexShrink: "0",
    inlineSize: "100%",
    paddingInline: "1.5",
    minBlockSize: { base: "52px", _flankWide: "62px" },
    fontSize: { base: "[19px]", _flankWide: "24", _flankSide: "17" },
    fontStretch: {
      base: "112%",
      _flankNarrowKeys: "100%",
      // The dock's key shares a phone's narrow side with the one that cancels.
      _sideways: "80%",
    },
    fontWeight: "850",
  }),
};
