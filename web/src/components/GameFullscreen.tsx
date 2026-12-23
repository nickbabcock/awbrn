import { useMediaQuery } from "@astryxdesign/core/hooks";
import { HStack } from "@astryxdesign/core/Stack";
import * as stylex from "@stylexjs/stylex";
import { useEffect, useState } from "react";
import type { GameFullscreenMode } from "#/canvas_courier/index.ts";
import { awbrnVars } from "#/themes/awbrnTokens.stylex.ts";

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
export function ImmersiveNoticeLine({ xstyle }: { xstyle?: stylex.StyleXStyles }) {
  const hasKeyboard = useMediaQuery(KEYBOARD_MEDIA);
  return (
    <HStack align="center" as="output" gap={0} xstyle={[styles.line, xstyle]}>
      {hasKeyboard ? "Press Esc to leave full screen" : "Tap the full screen key to leave"}
    </HStack>
  );
}

const styles = stylex.create({
  line: {
    color: awbrnVars.textOnInkStrong,
    fontWeight: 650,
  },
});
