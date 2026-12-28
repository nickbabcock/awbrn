import { Popover as Ark } from "@ark-ui/react/popover";
import type { ReactElement, ReactNode } from "react";
import { Layer } from "#/ui/Layer.tsx";
import { useBackCloses } from "#/ui/useBackCloses.ts";
import { css } from "#styled/css";
import type { SystemStyleObject } from "#styled/types";

/** A panel hung under the key it wraps. Its content exists only while it is open. */
export function Popover({
  align = "start",
  children,
  content,
  css: override,
  isOpen,
  label,
  onOpenChange,
  takesFocus = true,
  width,
}: {
  align?: "start" | "end";
  children: ReactElement;
  content: ReactNode;
  css?: SystemStyleObject;
  isOpen: boolean;
  label: string;
  onOpenChange: (isOpen: boolean) => void;
  /** False for content that takes the focus itself. */
  takesFocus?: boolean;
  width: number | string;
}) {
  useBackCloses(isOpen, () => onOpenChange(false));
  return (
    <Ark.Root
      autoFocus={takesFocus}
      lazyMount
      onOpenChange={({ open }) => onOpenChange(open)}
      open={isOpen}
      positioning={{ placement: `bottom-${align}`, gutter: 6 }}
      unmountOnExit
    >
      <Ark.Trigger asChild>{children}</Ark.Trigger>
      <Layer>
        <Ark.Positioner>
          <Ark.Content
            aria-label={label}
            className={css(floating, styles.panel, override)}
            style={{ inlineSize: width }}
          >
            {content}
          </Ark.Content>
        </Ark.Positioner>
      </Layer>
    </Ark.Root>
  );
}

/** What hangs from a key: a popover, a menu or a select's list. Over a dialog, which it may open from. */
export const floating = css.raw({
  zIndex: "60",
  maxBlockSize: "var(--available-height)",
  overflowY: "auto",
  overscrollBehavior: "contain",
  backgroundColor: "sheet",
  boxShadow: "{shadows.float}",
  color: "text",
  outlineStyle: "none",
  animationName: { _open: "appear", _reducedMotion: { _open: "none" } },
  animationDuration: "120ms",
  animationTimingFunction: "step",
});

const styles = {
  panel: css.raw({ maxInlineSize: "calc(100vw - 16px)", padding: "3" }),
};
