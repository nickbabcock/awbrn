import { createLink } from "@tanstack/react-router";
import type { ComponentPropsWithRef } from "react";
import { buttonCss, ButtonFace, faceName, type ButtonFaceProps } from "#/ui/Button.tsx";
import { css } from "#styled/css";
import type { SystemStyleObject } from "#styled/types";

type AnchorProps = Omit<ComponentPropsWithRef<"a">, "children" | "className">;

/** A link to another site that looks like a key. `RouterButton` goes to our own pages. */
export function ButtonLink({
  children,
  css: override,
  endContent,
  icon,
  isIconOnly = false,
  label,
  size,
  variant,
  width,
  ...props
}: ButtonFaceProps & AnchorProps) {
  const face = { children, endContent, icon, isIconOnly, label };
  return (
    <a
      {...props}
      aria-label={props["aria-label"] ?? faceName(face)}
      className={css(
        buttonCss({ variant, size, isIconOnly }),
        width && { inlineSize: "100%" },
        override,
      )}
    >
      <ButtonFace {...face} />
    </a>
  );
}

/** A link that looks like a key, to one of our own pages. */
export const RouterButton = createLink(ButtonLink);

/** A link in running text. */
export const TextLink = createLink(function TextLink({
  css: override,
  ...props
}: Omit<ComponentPropsWithRef<"a">, "className"> & { css?: SystemStyleObject }) {
  return <a {...props} className={css(styles.text, override)} />;
});

const styles = {
  text: css.raw({
    textStyle: "body",
    color: "mark",
    textDecorationLine: "underline",
    textDecorationThickness: "1px",
    textUnderlineOffset: "3px",
  }),
};
