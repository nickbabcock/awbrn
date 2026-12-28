import { uiAtlasSpriteStyle } from "#/components/game_sprites.ts";
import { css } from "#styled/css";
import type { SystemStyleObject } from "#styled/types";

/** One sprite from the game's interface atlas. Decorative unless given a `label`. */
export function UiSprite({
  label,
  name,
  scale = 1,
  css: cssProp,
}: {
  label?: string;
  name: string;
  /** Half scale is the art's own pixels on a 2x screen. */
  scale?: 0.5 | 1 | 2 | 3;
  css?: SystemStyleObject;
}) {
  const style = uiAtlasSpriteStyle(name, scale);
  if (!style) return null;
  return (
    // A pixel-sprite crop of the interface atlas: a bare box no component draws.
    <span
      aria-hidden={label ? undefined : true}
      aria-label={label}
      role={label ? "img" : undefined}
      style={style}
      className={css(styles.sprite, cssProp)}
    />
  );
}

const styles = {
  sprite: css.raw({ display: "inline-block", flexShrink: "0" }),
};
