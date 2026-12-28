import { useMediaQuery } from "#/ui/useMediaQuery.ts";
import { useEffect, useState } from "react";
import type { GameFullscreenMode } from "#/canvas_courier/index.ts";
import { css } from "#styled/css";
import type { SystemStyleObject } from "#styled/types";

/** Coarse pointers have no Esc, so the shortcut is only named where it exists. */
const KEYBOARD_MEDIA = "(pointer: fine)";

/** How long the immersive notice holds before it cuts away. */
const NOTICE_DURATION_MS = 4400;

/**
 * The one thing native full screen supplies that the fallback cannot: the
 * browser's own notice that Esc is the way out. Without it, the way out most
 * players reach for first is the back button, which leaves the match.
 *
 * True from the moment the board takes the screen by the fallback until the
 * notice has been up long enough to read.
 */
export function useImmersiveNotice(mode: GameFullscreenMode): boolean {
  const isImmersive = mode === "immersive";
  const [isShowing, setIsShowing] = useState(false);

  useEffect(() => {
    setIsShowing(isImmersive);
    if (!isImmersive) return;
    const timer = setTimeout(() => setIsShowing(false), NOTICE_DURATION_MS);
    return () => clearTimeout(timer);
  }, [isImmersive]);

  return isShowing;
}

/** The immersive notice as a line of text, for a screen's message slot. */
export function ImmersiveNoticeLine({ css: cssProp }: { css?: SystemStyleObject }) {
  const hasKeyboard = useMediaQuery(KEYBOARD_MEDIA);
  return (
    <output className={css(styles.line, cssProp)}>
      {hasKeyboard ? "Press Esc to leave full screen" : "Tap the full screen key to leave"}
    </output>
  );
}

const styles = {
  line: css.raw({
    display: "flex",
    alignItems: "center",
    gap: "0",
    color: "text",
    fontWeight: "650",
  }),
};
