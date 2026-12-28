import { Tooltip as Ark } from "@ark-ui/react/tooltip";
import { useEffect, useRef, useState, type ReactElement } from "react";
import { Layer } from "#/ui/Layer.tsx";
import { css } from "#styled/css";

/** Says more about the control it wraps, under the pointer or with the focus. */
export function Tooltip({
  children,
  content,
  isHeldShut: isHeld = false,
  opensOnPress = false,
  placement = "top",
}: {
  children: ReactElement;
  /** Without words, the tooltip stays shut. */
  content: string | undefined;
  isHeldShut?: boolean;
  /** For words found nowhere else: a finger has no other way to them. */
  opensOnPress?: boolean;
  placement?: "top" | "right";
}) {
  const [isOpen, setIsOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const isHeldShut = isHeld || !content;
  if (isHeldShut && isOpen) setIsOpen(false);
  // Both presses go on to what they were meant for. Ark's own Escape keeps the
  // press from the board, and it leaves a tip a finger opened to the blur, which
  // Safari does not send.
  useEffect(() => {
    if (!isOpen) return;
    const listeners = new AbortController();
    const onPage = { capture: true, signal: listeners.signal };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setIsOpen(false);
    };
    const onPointerDown = (event: PointerEvent) => {
      if (!trigger.current?.contains(event.target as Node)) setIsOpen(false);
    };
    window.addEventListener("keydown", onKeyDown, onPage);
    window.addEventListener("pointerdown", onPointerDown, onPage);
    return () => listeners.abort();
  }, [isOpen]);
  return (
    <Ark.Root
      closeDelay={100}
      closeOnClick={!opensOnPress}
      closeOnEscape={false}
      lazyMount
      onOpenChange={({ open }) => setIsOpen(open && !isHeldShut)}
      open={isOpen}
      openDelay={200}
      positioning={{ placement, gutter: 6 }}
      unmountOnExit
    >
      <Ark.Trigger
        asChild
        onClick={opensOnPress ? () => setIsOpen((wasOpen) => !wasOpen) : undefined}
        ref={trigger}
      >
        {children}
      </Ark.Trigger>
      <Layer>
        <Ark.Positioner>
          <Ark.Content className={css(tip)}>{content}</Ark.Content>
        </Ark.Positioner>
      </Layer>
    </Ark.Root>
  );
}

/** The box of a tooltip, over everything. */
export const tip = css.raw({
  zIndex: "70",
  maxInlineSize: "300px",
  paddingBlock: "1",
  paddingInline: "2",
  backgroundColor: "ink.900",
  boxShadow: "{shadows.float}",
  color: "white",
  fontSize: "13",
  lineHeight: "1.4",
});
