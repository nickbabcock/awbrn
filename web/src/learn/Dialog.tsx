import { useState, type CSSProperties } from "react";
import { CoArt } from "#/components/CoArt.tsx";
import { css } from "#styled/css";
import { armyOf, ENEMY, nameOf, standingVoices } from "./Guide.tsx";
import type { LessonFile, Line, Standing } from "./lesson.ts";

/** Each speaker with all they say in one go, and its first line. */
function voices(lines: readonly Line[]) {
  const said: { first: Line; text: string }[] = [];
  for (const line of lines) {
    const last = said.at(-1);
    if (last?.first.who === line.who) last.text += ` ${line.text}`;
    else said.push({ first: line, text: line.text });
  }
  return said;
}

/** The orders as their keys name them, inside a sentence. */
const ORDERS =
  /(End turn|Hyper Repair|Hyper Upgrade|(?<=[a-z,] )(?:Capture|Fire|Join|Load|Repair|Supply|Unload)\b)/;

/**
 * What the commanders say, each beside their picture: in a row under a desktop's board, one over
 * the other on a phone. It stands until something else is said, and keeps one height whatever is
 * said, so the board never moves. A press on its left half goes back over what was said, and on its
 * right half forward again.
 */
export function Dialog({
  isPast,
  lesson,
  standing,
}: {
  /** What was said is over, and steps back. */
  isPast: boolean;
  lesson: LessonFile;
  standing: Standing;
}) {
  const { log } = standing;
  const [{ at, back }, setBack] = useState({ at: 0, back: 0 });
  const standingLines = standingVoices(lesson, standing);
  // Something new brings the box back to now.
  const stepsBack = at === log.length ? back : 0;
  const earlier = log.filter(
    (lines) => lines.length > 0 && !lines.every((line) => standingLines.includes(line)),
  );
  const shown = stepsBack > 0 ? (earlier.at(-stepsBack) ?? []) : standingLines;
  const said = voices(shown);
  const size = (["one", "two", "more"] as const)[Math.min(said.length, 3) - 1];
  return (
    <div className={css(styles.box)}>
      {[
        { label: "Show what was said before", step: 1, isOffered: stepsBack < earlier.length },
        { label: "Show what was said next", step: -1, isOffered: stepsBack > 0 },
      ].map(({ isOffered, label, step }) =>
        isOffered ? (
          <button
            key={label}
            aria-label={label}
            onClick={() => setBack({ at: log.length, back: stepsBack + step })}
            onMouseDown={(event) => event.preventDefault()}
            type="button"
            className={css(styles.turn, step > 0 ? styles.back : styles.forward)}
          >
            {step > 0 ? "◂" : "▸"}
          </button>
        ) : null,
      )}
      {said.map(({ first, text }, index) => {
        const { who } = first;
        // The enemy answers from the other side.
        const isFar = who === ENEMY;
        return (
          <div
            // Each new thing comes in anew; what stood before it stays put.
            key={`${log.findLastIndex((lines) => lines.includes(first))} ${first.text}`}
            data-army={armyOf(who)}
            className={css(
              styles.voice,
              isFar && styles.far,
              isPast && stepsBack === 0 && styles.past,
            )}
            style={
              {
                "--said": text.length,
                "--to-board": isFar ? -1 : 1,
                animationDelay: index > 0 ? "400ms" : undefined,
              } as CSSProperties
            }
          >
            <span
              aria-hidden="true"
              className={css(styles.picture, said.length > 1 && styles.small)}
            >
              <span className={css(styles.enter, said.length > 1 && styles.raised)}>
                <CoArt coKey={who} facing={isFar ? "left" : "right"} x="50%" y={8} />
              </span>
            </span>
            <p className={css(styles.words, size && styles[size])}>
              <b className={css(styles.name)}>{nameOf(who)}</b>
              <span>
                {text.split(ORDERS).map((part, place) =>
                  place % 2 === 1 ? (
                    <em key={place} className={css(styles.order)}>
                      {part}
                    </em>
                  ) : (
                    part
                  ),
                )}
              </span>
            </p>
          </div>
        );
      })}
    </div>
  );
}

const styles = {
  box: css.raw({
    position: "relative",
    display: "flex",
    flexDirection: { base: "row", _upright: "column" },
    blockSize: { base: "120px", _upright: "172px", _sideways: "72px" },
    overflow: "hidden",
    containerType: "inline-size",
    borderColor: "text",
    borderStyle: "solid",
    borderWidth: "3px",
    backgroundColor: "ink.900",
    color: "text",
  }),
  // Each half of the box is a key, its arrow in the corner.
  turn: css.raw({
    position: "absolute",
    insetBlock: "0",
    zIndex: "1",
    display: "flex",
    alignItems: "flex-end",
    inlineSize: "50%",
    padding: "1.5",
    borderStyle: "none",
    backgroundColor: "transparent",
    color: "text",
    fontSize: "18",
    lineHeight: "1",
    textShadow: "0 0 3px {colors.ink.950}, 0 0 3px {colors.ink.950}",
    cursor: "pointer",
    outlineColor: { _focusVisible: "mark" },
    outlineOffset: "-4px",
    outlineStyle: { base: "none", _focusVisible: "solid" },
    outlineWidth: "2px",
  }),
  back: css.raw({ insetInlineStart: "0" }),
  forward: css.raw({ insetInlineEnd: "0", justifyContent: "flex-end" }),
  order: css.raw({ color: "gold", fontStyle: "normal" }),
  // Who says more takes more of the row.
  voice: css.raw({
    display: "flex",
    flexGrow: { base: "[var(--said)]", _upright: "1" },
    flexBasis: "0",
    minInlineSize: { base: "[36cqi]", _upright: "0" },
    minBlockSize: "0",
    "--said-by": "{colors.army.accent}",
    animationName: { base: "appear", _reducedMotion: "none" },
    animationDuration: "1ms",
    animationFillMode: "backwards",
    "& *": { animationDelay: "inherit", animationFillMode: "backwards" },
  }),
  far: css.raw({ flexDirection: "row-reverse", order: { base: "1", _upright: "0" } }),
  picture: css.raw({
    position: "relative",
    flexShrink: "0",
    inlineSize: { base: "128px", _upright: "104px", _sideways: "72px" },
    overflow: "hidden",
    backgroundColor: "army.accent",
  }),
  small: css.raw({
    inlineSize: { base: "[clamp(56px, 9.3cqi, 104px)]", _upright: "80px", _sideways: "56px" },
  }),
  enter: css.raw({
    position: "absolute",
    inset: "0",
    animationName: { base: "stepIn", _reducedMotion: "none" },
    animationDuration: "200ms",
    animationTimingFunction: "[cubic-bezier(.2, .8, .2, 1)]",
    // Too little height for a face at twice its size.
    zoom: { base: "1", _sideways: "0.5" },
  }),
  // A phone's half of the box holds a face only with the top of its hair gone.
  raised: css.raw({ insetBlockStart: { _upright: "-14px" } }),
  words: css.raw({
    flexGrow: "1",
    minInlineSize: "0",
    margin: "0",
    paddingBlock: { base: "2", _upright: "1", _sideways: "1.5" },
    paddingInline: { base: "4", _upright: "2.5", _sideways: "2.5" },
    overflowY: "auto",
    fontWeight: "650",
    lineHeight: "1.25",
    textWrap: "pretty",
    animationName: { base: "speak", _reducedMotion: "none" },
    animationDuration: "600ms",
  }),
  one: css.raw({
    fontSize: { base: "[clamp(16px, 2.3cqi, 24px)]", _upright: "18", _sideways: "15" },
  }),
  two: css.raw({
    fontSize: { base: "[clamp(14px, 1.8cqi, 20px)]", _upright: "15", _sideways: "13" },
  }),
  more: css.raw({
    "& b": { display: { _upright: "inline" } },
    fontSize: { base: "[clamp(13px, 1.5cqi, 17px)]", _upright: "13", _sideways: "12" },
  }),
  past: css.raw({ opacity: "0.5" }),
  name: css.raw({
    display: { base: "block", _sideways: "inline" },
    marginBlockEnd: "0.5",
    marginInlineEnd: "1.5",
    color: "army.text",
    fontSize: "[max(12px, 0.68em)]",
    fontWeight: "850",
  }),
};
