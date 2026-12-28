import "react";

declare module "react" {
  interface CSSProperties {
    /** A value known only at run time, for `css()` to read as `var(--name)`. */
    [name: `--${string}`]: string | number | undefined;
  }
}
