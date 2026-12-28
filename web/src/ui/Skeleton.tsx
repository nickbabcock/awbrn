import { css } from "#styled/css";

/** Holds the place of what is loading. Nothing pulses. */
export function Skeleton({ height, width }: { height: number; width?: string }) {
  return (
    <div
      aria-hidden="true"
      className={css({ backgroundColor: "paper.well" })}
      style={{ blockSize: height, inlineSize: width }}
    />
  );
}
