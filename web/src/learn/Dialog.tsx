import { useEffect, useState, type CSSProperties } from "react";
import { CoArt } from "#/components/CoArt.tsx";
import { css } from "#styled/css";
import { armyOf, nameOf, standingVoices } from "./Guide.tsx";
import { ENEMY, type Line, type Standing } from "./lesson.ts";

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
 * said, so the board never moves. Its arrows go back over what
 * was said, and forward again.
 */
export function Dialog({
  inHand,
  isPast,
  standing,
}: {
  /** Where the unit in hand stands. To pick one up, as to hear something new, brings the box back to now. */
  inHand: string | undefined;
  /** What was said is over, and steps back. */
  isPast: boolean;
  standing: Standing;
}) {
  const { log } = standing;
  const [stepsBack, setStepsBack] = useState(0);
  useEffect(() => setStepsBack(0), [log, inHand]);
  const standingLines = standingVoices(standing);
  const earlier = log.filter(
    (lines, index) =>
      !lines.every((line) => standingLines.includes(line)) &&
      // A goal asked for each morning is one line to go back to.
      log.findLastIndex((later) => later[0] === lines[0]) === index,
  );
  const shown = stepsBack > 0 ? (earlier.at(-stepsBack) ?? []) : standingLines;
  const said = voices(shown);
  const size = (["one", "two", "more"] as const)[Math.min(said.length, 3) - 1];
  return (
    <div className={css(styles.box)}>
      <div className={css(styles.voices)}>
        {said.map(({ first, text }, index) => {
          const { who } = first;
          // The enemy answers from the other side.
          const isFar = who === ENEMY && index === said.length - 1;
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
                <b className={css(styles.name)}>
                  {nameOf(who)}
                  {stepsBack > 0 && index === 0 ? ", earlier" : null}
                </b>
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
      <div className={css(styles.rail)}>
        {[
          { arrow: "◂", label: "Show what was said before", to: stepsBack + 1 },
          { arrow: "▸", label: "Show what was said next", to: stepsBack - 1 },
        ].map(({ arrow, label, to }) => (
          <button
            key={label}
            aria-label={label}
            disabled={to < 0 || to > earlier.length}
            onClick={() => setStepsBack(to)}
            onMouseDown={(event) => event.preventDefault()}
            type="button"
            className={css(styles.turn)}
          >
            {arrow}
          </button>
        ))}
      </div>
    </div>
  );
}

const styles = {
  box: css.raw({
    display: "flex",
    blockSize: { base: "120px", _upright: "172px", _sideways: "72px" },
    overflow: "hidden",
    borderColor: "text",
    borderStyle: "solid",
    borderWidth: "3px",
    backgroundColor: "ink.900",
    color: "text",
  }),
  voices: css.raw({
    display: "flex",
    flexDirection: { base: "row", _upright: "column" },
    flexGrow: "1",
    minInlineSize: "0",
    containerType: "inline-size",
  }),
  rail: css.raw({
    display: "flex",
    flexDirection: "column",
    flexShrink: "0",
    inlineSize: { base: "40px", _upright: "36px", _sideways: "36px" },
  }),
  turn: css.raw({
    flexGrow: "1",
    borderStyle: "none",
    backgroundColor: { base: "ink.700", _disabled: "transparent" },
    color: { base: "text", _disabled: "ink.700" },
    fontSize: "22",
    lineHeight: "1",
    cursor: { base: "pointer", _disabled: "default" },
    outlineColor: { _focusVisible: "mark" },
    outlineOffset: "-4px",
    outlineStyle: { base: "none", _focusVisible: "solid" },
    outlineWidth: "2px",
  }),
  order: css.raw({ color: "gold", fontStyle: "normal" }),
  // Who says more takes more of the row.
  voice: css.raw({
    display: "flex",
    flexGrow: { base: "[var(--said)]", _upright: "1" },
    flexBasis: { base: "0", _upright: "auto" },
    minInlineSize: { base: "[36cqi]", _upright: "0" },
    minBlockSize: "0",
    "--said-by": "{colors.army.accent}",
    animationName: { base: "appear", _reducedMotion: "none" },
    animationDuration: "1ms",
    animationFillMode: "backwards",
    "& *": { animationDelay: "inherit", animationFillMode: "backwards" },
  }),
  far: css.raw({ flexDirection: "row-reverse" }),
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
    fontSize: { base: "[clamp(13px, 1.8cqi, 20px)]", _upright: "14", _sideways: "12" },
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
