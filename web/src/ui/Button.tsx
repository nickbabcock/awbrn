import {
  useEffect,
  useState,
  type ComponentPropsWithRef,
  type MouseEvent,
  type ReactNode,
} from "react";
import { IconSpinner } from "#/ui/icons.tsx";
import { Tooltip } from "#/ui/Tooltip.tsx";
import { css, cva } from "#styled/css";
import type { RecipeVariantProps, SystemStyleObject } from "#styled/types";

/** What a key shows, whether it is a button or a link. */
export type ButtonFaceProps = ButtonVariants & {
  /** Drawn in place of the label, which stays the key's name. */
  children?: ReactNode;
  css?: SystemStyleObject;
  endContent?: ReactNode;
  icon?: ReactNode;
  isIconOnly?: boolean;
  label: string;
  width?: "100%";
};

export type ButtonProps = ButtonFaceProps &
  Omit<ComponentPropsWithRef<"button">, "children" | "className" | "disabled" | "style"> & {
    /** Keeps the key busy until the promise it returns settles. */
    clickAction?: (event: MouseEvent<HTMLButtonElement>) => unknown;
    isDisabled?: boolean;
    isLoading?: boolean;
    tooltip?: string;
  };

/**
 * A key that sent a request (`isLoading`, or a `clickAction` whose promise is
 * pending) keeps its label and its width and ignores presses until the answer.
 * After a short hold, so a quick answer never flashes, a spinner takes the
 * icon's place, or sits beside the label of a key with no icon.
 */
export function Button(given: ButtonProps) {
  const {
    children,
    clickAction,
    css: override,
    endContent,
    icon,
    isDisabled = false,
    isIconOnly = false,
    isLoading = false,
    label,
    onClick,
    size,
    tooltip,
    variant,
    width,
    ...props
  } = given;
  const [isPending, setIsPending] = useState(false);
  const isBusy = isLoading || isPending;
  const showsSpinner = useHeldFlag(isBusy, SPINNER_HOLD_MS);
  const face = { children, endContent, icon, isIconOnly, label };

  const press = (event: MouseEvent<HTMLButtonElement>) => {
    // A form's submit included.
    if (isBusy || isDisabled) {
      event.preventDefault();
      return;
    }
    onClick?.(event);
    const result = clickAction?.(event);
    if (result instanceof Promise) {
      setIsPending(true);
      result.finally(() => setIsPending(false)).catch(() => {});
    }
  };

  const key = (
    <button
      type="button"
      {...props}
      aria-busy={isBusy || props["aria-busy"] || undefined}
      // Still focusable, so that its tooltip can say why.
      aria-disabled={isDisabled || undefined}
      aria-label={props["aria-label"] ?? faceName(face)}
      className={css(
        button.raw({ variant, size, isIconOnly }),
        isBusy && { cursor: "progress" },
        showsSpinner && !icon && !isIconOnly && styles.spinnerRoom,
        width && { inlineSize: "100%" },
        override,
      )}
      onClick={press}
    >
      <ButtonFace {...face} isSpinning={showsSpinner} />
    </button>
  );
  // A key keeps its place in the tree, and so the focus, while its tooltip comes and goes.
  return "tooltip" in given ? <Tooltip content={tooltip}>{key}</Tooltip> : key;
}

/** The accessible name a key needs when its own words are not its label. */
export function faceName({ children, isIconOnly, label }: ButtonFaceProps): string | undefined {
  return isIconOnly || children ? label : undefined;
}

export function ButtonFace({
  children,
  endContent,
  icon,
  isIconOnly = false,
  isSpinning = false,
  label,
}: ButtonFaceProps & { isSpinning?: boolean }) {
  const spinner = isSpinning ? <IconSpinner className={css(styles.spinner)} /> : null;
  return (
    <>
      {(icon || isIconOnly) && <span className={css(styles.icon)}>{spinner ?? icon}</span>}
      {isIconOnly ? null : (
        <span className={css(styles.label)}>
          {spinner && !icon ? (
            <span className={css(styles.spinning)}>
              {spinner}
              {children ?? label}
            </span>
          ) : (
            (children ?? label)
          )}
        </span>
      )}
      {endContent ? <span className={css(styles.icon)}>{endContent}</span> : null}
    </>
  );
}

const SPINNER_HOLD_MS = 85;

/** True once `value` has stayed true for `ms`; false at once when it drops. */
function useHeldFlag(value: boolean, ms: number): boolean {
  const [held, setHeld] = useState(false);
  useEffect(() => {
    if (!value) {
      setHeld(false);
      return;
    }
    const timer = window.setTimeout(() => setHeld(true), ms);
    return () => window.clearTimeout(timer);
  }, [ms, value]);
  return held && value;
}

/** The look of a key, for what is not a `<button>`. */
export const buttonCss = (variants: ButtonVariants): SystemStyleObject => button.raw(variants);

type ButtonVariants = RecipeVariantProps<typeof button>;

const button = cva({
  base: {
    position: "relative",
    display: "inline-flex",
    alignItems: "center",
    justifyContent: "center",
    gap: "2",
    minInlineSize: "0",
    maxInlineSize: "100%",
    paddingBlock: "2",
    paddingInline: "3",
    borderStyle: "solid",
    borderWidth: "2px",
    fontWeight: "750",
    lineHeight: "1.3",
    textDecorationLine: "none",
    whiteSpace: "nowrap",
    // A disabled key fades rather than grays out, so its kind stays readable.
    opacity: { _disabled: "0.45" },
    cursor: { base: "pointer", _disabled: "not-allowed" },
    transform: { _canHover: { _active: "scale(0.98)" }, _reducedMotion: { _active: "none" } },
    transitionDuration: { base: "90ms", _reducedMotion: "0s" },
    transitionProperty: "background-color, color, opacity, transform",
    transitionTimingFunction: "step",
  },
  variants: {
    variant: {
      // The next press: solid white on a lip that a press pushes flat. The cut
      // corners clip an outer focus ring, so this one is ink, inside.
      primary: {
        borderStyle: "none",
        backgroundColor: "mark",
        boxShadow: { base: "inset 0 -5px 0 {colors.ink.300}", _active: "none" },
        clipPath:
          "polygon(0 6px, 6px 6px, 6px 0, calc(100% - 6px) 0, calc(100% - 6px) 6px, 100% 6px, 100% calc(100% - 6px), calc(100% - 6px) calc(100% - 6px), calc(100% - 6px) 100%, 6px 100%, 6px calc(100% - 6px), 0 calc(100% - 6px))",
        color: "mark.on",
        fontStretch: "112%",
        fontWeight: "850",
        outlineColor: "mark.on",
        outlineOffset: "-9px",
      },
      secondary: {
        borderColor: "mark",
        backgroundColor: { base: "transparent", _hover: "tint.hover", _active: "tint.pressed" },
        color: "mark",
      },
      ghost: {
        borderColor: "transparent",
        backgroundColor: { base: "transparent", _hover: "tint.hover", _active: "tint.pressed" },
        color: "text.secondary",
      },
      destructive: {
        borderColor: "danger",
        backgroundColor: { base: "transparent", _hover: "tint.hover", _active: "tint.pressed" },
        color: "danger",
      },
    },
    size: {
      sm: { blockSize: { base: "32px", _coarse: "44px" }, fontSize: "13.5" },
      md: { blockSize: { base: "40px", _coarse: "44px" }, fontSize: "14.5" },
      lg: { blockSize: { base: "48px", _coarse: "52px" }, fontSize: "16" },
    },
    isIconOnly: {
      true: { aspectRatio: "1", flexShrink: "0", paddingBlock: "0", paddingInline: "0" },
    },
  },
  defaultVariants: { variant: "secondary", size: "md" },
});

const styles = {
  icon: css.raw({
    display: "inline-flex",
    alignItems: "center",
    justifyContent: "center",
    flexShrink: "0",
    fontSize: "16",
  }),
  label: css.raw({ minInlineSize: "0", overflow: "hidden", textOverflow: "ellipsis" }),
  spinning: css.raw({ display: "flex", alignItems: "center", gap: "1" }),
  // The spinner and its gap come out of the key's own padding, half from each
  // side, so the box holds still.
  spinnerRoom: css.raw({ paddingInline: "[calc({spacing.3} - (1rem + {spacing.1}) / 2)]" }),
  spinner: css.raw({
    fontSize: "16",
    animationName: { base: "turn", _reducedMotion: "none" },
    animationDuration: "800ms",
    animationIterationCount: "infinite",
    animationTimingFunction: "[steps(8, jump-start)]",
  }),
};
