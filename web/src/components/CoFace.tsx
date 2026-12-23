import { Stack } from "@astryxdesign/core/Stack";
import * as stylex from "@stylexjs/stylex";
import { FactionLogo } from "#/components/FactionLogo.tsx";
import {
  type CoPortraitEntry,
  DEFAULT_CO_PORTRAIT_KEY,
  resolveCoPortrait,
} from "#/components/co_portraits.ts";
import { awbrnVars } from "#/themes/awbrnTokens.stylex.ts";
import { factionColorVar } from "#/ui/faction_colors.ts";

/**
 * A commander's face on their army's color, at 32px or 64px so the portrait is
 * never resampled. Larger pictures are `CoArt`.
 *
 * `isOpenSeat` is only for a seat someone can still take. A seat whose
 * commander is unknown draws a question mark instead, so it never reads as a
 * seat to take.
 */
export function CoFace({
  coKey,
  factionCode,
  isBanned = false,
  isDecorative = false,
  isOpenSeat = false,
  label,
  size = "sm",
  xstyle,
}: {
  coKey?: string | null;
  factionCode?: string | null;
  isBanned?: boolean;
  isDecorative?: boolean;
  isOpenSeat?: boolean;
  label?: string;
  size?: "sm" | "md";
  xstyle?: stylex.StyleXStyles;
}) {
  const scale = size === "sm" ? 1 : 2;
  const portrait = isOpenSeat ? null : resolveCoPortrait(null, coKey);
  const isHidden = portrait?.key === DEFAULT_CO_PORTRAIT_KEY;
  const name =
    label ?? (isOpenSeat ? "Open seat" : isHidden ? "No commander" : portrait?.displayName);
  return (
    // A bare box: Astryx's Stack takes no title.
    <span
      aria-hidden={isDecorative ? true : undefined}
      aria-label={isDecorative ? undefined : name}
      role={isDecorative ? undefined : "img"}
      title={isDecorative ? undefined : name}
      {...stylex.props(
        styles.face,
        styles.size(32 * scale),
        isOpenSeat && styles.openSeat,
        factionCode && !isOpenSeat ? styles.ground(factionColorVar(factionCode, "accent")) : null,
        isBanned && styles.banned,
        xstyle,
      )}
    >
      {portrait === null ? (
        factionCode ? (
          <Stack as="span" xstyle={styles.empty}>
            <FactionLogo factionCode={factionCode} isLabelHidden size={14 * scale} />
          </Stack>
        ) : null
      ) : isHidden ? (
        <Stack as="span" xstyle={styles.unknown(20 * scale)}>
          ?
        </Stack>
      ) : (
        <PortraitSprite portrait={portrait} scale={scale} />
      )}
    </span>
  );
}

/**
 * A commander's portrait cell from the sheet, drawn at `scale`. Scaling the
 * background box keeps the cell on whole pixels, so the art stays crisp
 * instead of being resampled by a transform.
 */
export function PortraitSprite({
  portrait,
  scale,
  xstyle,
  ...aria
}: {
  "aria-label"?: string;
  portrait: CoPortraitEntry;
  role?: "img";
  scale: number;
  title?: string;
  xstyle?: stylex.StyleXStyles;
}) {
  return (
    // A pixel-sprite crop of the portrait sheet: a bare box no component draws.
    <span
      {...aria}
      {...stylex.props(
        styles.sprite,
        styles.spriteAt(
          portrait.sheetUrl,
          Math.round(portrait.sheetWidth * scale),
          Math.round(portrait.sheetHeight * scale),
          Math.round(portrait.x * scale),
          Math.round(portrait.y * scale),
          Math.round(portrait.width * scale),
          Math.round(portrait.height * scale),
        ),
        xstyle,
      )}
    />
  );
}

const styles = stylex.create({
  face: {
    position: "relative",
    display: "inline-grid",
    placeItems: "center",
    flexShrink: 0,
    overflow: "hidden",
    backgroundColor: awbrnVars.ink700,
  },
  size: (size: number) => ({
    inlineSize: `${size}px`,
    blockSize: `${size}px`,
  }),
  ground: (color: string) => ({
    backgroundColor: color,
  }),
  // Gray, with a bar through it.
  banned: {
    filter: "grayscale(1)",
    "::after": {
      content: '""',
      position: "absolute",
      inset: 0,
      backgroundImage: `linear-gradient(to top right, transparent calc(50% - 2px), ${awbrnVars.textOnInkStrong} calc(50% - 2px) calc(50% + 2px), transparent calc(50% + 2px)), linear-gradient(rgba(12, 10, 18, 0.55) 0 0)`,
    },
  },
  unknown: (size: number) => ({
    fontSize: `${size}px`,
    fontStretch: "125%",
    fontWeight: 900,
    lineHeight: 1,
    color: awbrnVars.textOnInkStrong,
  }),
  sprite: {
    display: "block",
    flexShrink: 0,
    backgroundRepeat: "no-repeat",
    imageRendering: "pixelated",
  },
  spriteAt: (
    url: string,
    sheetWidth: number,
    sheetHeight: number,
    x: number,
    y: number,
    width: number,
    height: number,
  ) => ({
    inlineSize: `${width}px`,
    blockSize: `${height}px`,
    backgroundImage: `url(${url})`,
    backgroundSize: `${sheetWidth}px ${sheetHeight}px`,
    backgroundPosition: `-${x}px -${y}px`,
  }),
  openSeat: {
    backgroundColor: "transparent",
    boxShadow: `inset 0 0 0 2px ${awbrnVars.ruleStrong}`,
  },
  empty: {
    display: "inline-grid",
    filter: "grayscale(1) opacity(0.6)",
  },
});
