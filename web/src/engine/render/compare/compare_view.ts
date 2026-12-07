/**
 * Bevy's canvas and Pixi's, laid out to compare by eye: side by side, one
 * over the other with a wipe between them, their difference, or a heatmap of
 * the pixels that differ. A developer's view, for `?renderer=compare`.
 *
 * Pixi's canvas is the one the board takes input on; Bevy's only shows.
 */
import {
  borderVars,
  colorVars,
  radiusVars,
  spacingVars,
  typeScaleVars,
  typographyVars,
} from "@astryxdesign/core/theme/tokens.stylex";
import * as stylex from "@stylexjs/stylex";
import type { CanvasCourierCompanion } from "#/canvas_courier/index.ts";
import { COMPARE_PRESETS, describeParity, parseComparePreset } from "./presets.ts";
import type { CompareParity, ComparePreset } from "./presets.ts";

const PRESET_STORAGE_KEY = "awbrn.compare.preset";

const styles = stylex.create({
  frame: {
    position: "relative",
    display: "flex",
    width: "100%",
    height: "100%",
    overflow: "hidden",
    isolation: "isolate",
  },
  pane: {
    position: "relative",
    flexBasis: 0,
    flexGrow: 1,
    flexShrink: 1,
    minWidth: 0,
    margin: 0,
  },
  stacked: {
    position: "absolute",
    inset: 0,
  },
  /** Bevy's pane, over Pixi's, when stacked. */
  over: {
    zIndex: 1,
    pointerEvents: "none",
  },
  difference: {
    mixBlendMode: "difference",
  },
  dimmed: {
    filter: "grayscale(1) brightness(0.35)",
  },
  clip: (clipPath: string) => ({ clipPath }),
  hidden: {
    display: "none",
  },
  heat: {
    position: "absolute",
    inset: 0,
    zIndex: 2,
    display: "block",
    width: "100%",
    height: "100%",
    imageRendering: "pixelated",
    pointerEvents: "none",
  },
  caption: {
    position: "absolute",
    bottom: spacingVars["--spacing-1"],
    paddingBlock: spacingVars["--spacing-0-5"],
    paddingInline: spacingVars["--spacing-1-5"],
    borderRadius: radiusVars["--radius-inner"],
    backgroundColor: colorVars["--color-background-card"],
    color: colorVars["--color-text-secondary"],
    fontFamily: typographyVars["--font-family-code"],
    fontSize: typeScaleVars["--text-supporting-size"],
    pointerEvents: "none",
  },
  captionLeft: {
    left: spacingVars["--spacing-1"],
  },
  captionRight: {
    right: spacingVars["--spacing-1"],
  },
  toolbar: {
    position: "absolute",
    top: spacingVars["--spacing-1"],
    left: spacingVars["--spacing-1"],
    zIndex: 3,
    display: "flex",
    flexWrap: "wrap",
    alignItems: "center",
    gap: spacingVars["--spacing-1"],
    maxWidth: `calc(100% - 2 * ${spacingVars["--spacing-1"]})`,
    padding: spacingVars["--spacing-1"],
    borderRadius: radiusVars["--radius-element"],
    backgroundColor: colorVars["--color-background-card"],
    color: colorVars["--color-text-primary"],
    fontFamily: typographyVars["--font-family-code"],
    fontSize: typeScaleVars["--text-supporting-size"],
  },
  button: {
    paddingBlock: spacingVars["--spacing-0-5"],
    paddingInline: spacingVars["--spacing-1-5"],
    borderWidth: borderVars["--border-width"],
    borderStyle: "solid",
    borderColor: colorVars["--color-border"],
    borderRadius: radiusVars["--radius-inner"],
    backgroundColor: {
      default: "transparent",
      ":hover": colorVars["--color-background-muted"],
    },
    color: "inherit",
    font: "inherit",
    cursor: "pointer",
  },
  pressed: {
    borderColor: colorVars["--color-accent"],
    backgroundColor: colorVars["--color-accent"],
    color: colorVars["--color-on-accent"],
  },
  readout: {
    color: colorVars["--color-text-secondary"],
    whiteSpace: "nowrap",
  },
  wipeLine: (left: string) => ({
    position: "absolute",
    top: 0,
    left,
    width: 0,
    height: "100%",
    zIndex: 2,
    margin: 0,
    borderStyle: "none",
    borderWidth: 0,
    borderLeftWidth: borderVars["--border-width"],
    borderLeftStyle: "solid",
    borderLeftColor: colorVars["--color-accent"],
    pointerEvents: "none",
  }),
  wipeRange: {
    position: "absolute",
    left: 0,
    right: 0,
    bottom: spacingVars["--spacing-6"],
    zIndex: 3,
    width: "100%",
    margin: 0,
    accentColor: colorVars["--color-accent"],
    cursor: "ew-resize",
  },
});

/** Sets an element's class and any dynamic style StyleX gives with it. */
function apply(element: HTMLElement, ...xstyle: stylex.StyleXStyles[]): void {
  const { className, style } = stylex.props(...xstyle);
  element.className = className ?? "";
  element.removeAttribute("style");
  for (const [property, value] of Object.entries(style ?? {})) {
    element.style.setProperty(property, String(value));
  }
}

function readStoredPreset(): ComparePreset {
  try {
    return parseComparePreset(window.localStorage?.getItem(PRESET_STORAGE_KEY));
  } catch {
    return "side";
  }
}

/** How often the readout and the heatmap catch up, in milliseconds. */
const REFRESH_MS = 400;

/**
 * Lays out the canvases of a comparing game: the host's first (Pixi's,
 * which takes input) and its companion (Bevy's).
 */
export function compareCompanion(
  comparison: () => Promise<CompareParity | null>,
): CanvasCourierCompanion {
  let preset = readStoredPreset();
  let wipe = 50;
  let timer: ReturnType<typeof setInterval> | undefined;
  /** A read of the parity status is out. */
  let reading = false;
  /**
   * A heatmap capture is out. A paused game draws no frame for it, so it
   * may wait long; the readout is read apart from it meanwhile.
   */
  let capturing = false;
  let heatShown = false;

  const frame = document.createElement("section");
  frame.setAttribute("aria-label", "Bevy and Pixi compared");
  const bevyPane = document.createElement("figure");
  const pixiPane = document.createElement("figure");
  const bevyCaption = document.createElement("figcaption");
  const pixiCaption = document.createElement("figcaption");
  bevyCaption.textContent = "Bevy · WebGPU";
  pixiCaption.textContent = "Pixi · WebGL2";
  const heat = document.createElement("canvas");
  heat.setAttribute("aria-hidden", "true");
  const heatContext = heat.getContext("bitmaprenderer");
  const line = document.createElement("hr");
  line.setAttribute("aria-hidden", "true");
  const range = document.createElement("input");
  range.type = "range";
  range.min = "0";
  range.max = "100";
  range.step = "1";
  range.value = String(wipe);
  range.setAttribute("aria-label", "Wipe: Bevy left of it, Pixi right");

  const toolbar = document.createElement("section");
  toolbar.setAttribute("role", "toolbar");
  toolbar.setAttribute("aria-label", "Compare renderers");
  const buttons = COMPARE_PRESETS.map(({ preset: value, label }) => {
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = label;
    button.addEventListener("click", () => setPreset(value));
    return { value, button };
  });
  const readout = document.createElement("output");
  readout.textContent = describeParity(null, null);
  for (const { button } of buttons) toolbar.appendChild(button);
  toolbar.appendChild(readout);

  range.addEventListener("input", () => {
    wipe = Number(range.value);
    layout();
  });

  function layout(): void {
    const stacked = preset !== "side";
    apply(frame, styles.frame);
    apply(
      bevyPane,
      styles.pane,
      stacked && styles.stacked,
      stacked && styles.over,
      preset === "wipe" && styles.clip(`inset(0 ${100 - wipe}% 0 0)`),
      preset === "difference" && styles.difference,
      preset === "heatmap" && styles.hidden,
    );
    apply(pixiPane, styles.pane, stacked && styles.stacked, preset === "heatmap" && styles.dimmed);
    apply(
      bevyCaption,
      styles.caption,
      styles.captionLeft,
      stacked && preset !== "wipe" && styles.hidden,
    );
    apply(
      pixiCaption,
      styles.caption,
      styles.captionRight,
      stacked && preset !== "wipe" && styles.hidden,
    );
    apply(heat, styles.heat, (preset !== "heatmap" || !heatShown) && styles.hidden);
    apply(line, styles.wipeLine(`${wipe}%`), preset !== "wipe" && styles.hidden);
    apply(range, styles.wipeRange, preset !== "wipe" && styles.hidden);
    apply(toolbar, styles.toolbar);
    apply(readout, styles.readout);
    for (const { value, button } of buttons) {
      apply(button, styles.button, value === preset && styles.pressed);
      button.setAttribute("aria-pressed", String(value === preset));
    }
  }

  function setPreset(next: ComparePreset): void {
    preset = next;
    heatShown = false;
    try {
      window.localStorage?.setItem(PRESET_STORAGE_KEY, next);
    } catch {
      // A preset not kept is still shown.
    }
    layout();
    void refresh();
  }

  async function refresh(): Promise<void> {
    if (!frame.isConnected) return;
    let parity: CompareParity | null;
    try {
      parity = await comparison();
    } catch {
      // The game is not ready yet, or is going away.
      return;
    }
    if (!parity) return;
    if (preset === "heatmap" && !capturing) void refreshHeatmap(parity);
    if (reading) return;
    reading = true;
    try {
      const { latest, stats } = await parity.status();
      readout.textContent = describeParity(latest, stats);
    } catch {
      // The game is not ready yet, or is going away.
    } finally {
      reading = false;
    }
  }

  async function refreshHeatmap(parity: CompareParity): Promise<void> {
    capturing = true;
    try {
      // A paused game is left alone: the heatmap waits for its next frame.
      const { images } = await parity.capture({ heatmap: true, drawWhenPaused: false });
      const heatmap = images?.heatmap;
      if (heatmap && preset === "heatmap") {
        heat.width = heatmap.width;
        heat.height = heatmap.height;
        heatContext?.transferFromImageBitmap(heatmap);
        if (!heatShown) {
          heatShown = true;
          layout();
        }
      } else {
        // The preset left the heatmap while the capture waited.
        heatmap?.close();
      }
    } catch {
      // The game is not ready yet, or is going away.
    } finally {
      capturing = false;
    }
  }

  return {
    frame(primary, companion) {
      // Element.append is Cloudflare's HTMLRewriter's to the type checker.
      bevyPane.appendChild(companion);
      bevyPane.appendChild(bevyCaption);
      pixiPane.appendChild(primary);
      pixiPane.appendChild(pixiCaption);
      // Bevy first, so it is on the left side by side and left of the wipe.
      for (const child of [bevyPane, pixiPane, heat, line, range, toolbar]) {
        frame.appendChild(child);
      }
      layout();
      timer = setInterval(() => void refresh(), REFRESH_MS);
      return frame;
    },
    dispose() {
      clearInterval(timer);
    },
  };
}
