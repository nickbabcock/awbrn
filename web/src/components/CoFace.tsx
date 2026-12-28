import { FactionLogo } from "#/components/FactionLogo.tsx";
import { type CoPortraitEntry, getCoPortrait } from "#/components/co_portraits.ts";
import { css } from "#styled/css";
import type { SystemStyleObject } from "#styled/types";

/**
 * A commander's face on their army's color, at 32px or 64px so it is never resampled.
 * `isOpenSeat` is only for a seat someone can still take.
 */
export function CoFace({
  coKey,
  factionCode,
  isDecorative = false,
  isOpenSeat = false,
  size = "sm",
  css: cssProp,
}: {
  coKey?: string | null;
  factionCode?: string | null;
  isDecorative?: boolean;
  isOpenSeat?: boolean;
  size?: "sm" | "md";
  css?: SystemStyleObject;
}) {
  const scale = size === "sm" ? 1 : 2;
  const portrait = getCoPortrait(coKey);
  const name = isOpenSeat ? "Open seat" : (portrait?.displayName ?? "No commander");
  return (
    <span
      data-army={factionCode}
      aria-hidden={isDecorative ? true : undefined}
      aria-label={isDecorative ? undefined : name}
      role={isDecorative ? undefined : "img"}
      title={isDecorative ? undefined : name}
      className={css(
        styles.face,
        isOpenSeat && styles.openSeat,
        factionCode && !isOpenSeat ? { backgroundColor: "army.accent" } : null,
        cssProp,
      )}
      style={{ inlineSize: `${32 * scale}px`, blockSize: `${32 * scale}px` }}
    >
      {isOpenSeat ? (
        factionCode ? (
          <span className={css(styles.empty)}>
            <FactionLogo factionCode={factionCode} isLabelHidden size={14 * scale} />
          </span>
        ) : null
      ) : portrait ? (
        <PortraitSprite portrait={portrait} scale={scale} />
      ) : (
        <span className={css(styles.unknown)} style={{ fontSize: `${20 * scale}px` }}>
          ?
        </span>
      )}
    </span>
  );
}

/** A commander's portrait cell, scaled by its background box so the art stays crisp. */
export function PortraitSprite({
  portrait,
  scale,
  css: cssProp,
}: {
  portrait: CoPortraitEntry;
  scale: number;
  css?: SystemStyleObject;
}) {
  return (
    <span
      className={css(styles.sprite, cssProp)}
      style={{
        inlineSize: `${Math.round(portrait.width * scale)}px`,
        blockSize: `${Math.round(portrait.height * scale)}px`,
        backgroundImage: `url(${portrait.sheetUrl})`,
        backgroundSize: `${Math.round(portrait.sheetWidth * scale)}px ${Math.round(portrait.sheetHeight * scale)}px`,
        backgroundPosition: `-${Math.round(portrait.x * scale)}px -${Math.round(portrait.y * scale)}px`,
      }}
    />
  );
}

const styles = {
  face: css.raw({
    position: "relative",
    display: "inline-grid",
    placeItems: "center",
    flexShrink: "0",
    overflow: "hidden",
    backgroundColor: "ink.700",
  }),

  unknown: css.raw({ fontStretch: "125%", fontWeight: "900", lineHeight: "1", color: "text" }),
  sprite: css.raw({
    display: "block",
    flexShrink: "0",
    backgroundRepeat: "no-repeat",
    imageRendering: "pixelated",
  }),

  openSeat: css.raw({
    backgroundColor: "transparent",
    boxShadow: "inset 0 0 0 2px {colors.rule.strong}",
  }),
  empty: css.raw({
    flexDirection: "column",
    display: "inline-grid",
    filter: "grayscale(1) opacity(0.6)",
  }),
};
