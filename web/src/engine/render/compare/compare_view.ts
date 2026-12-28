/**
 * Bevy's canvas and Pixi's, laid out to compare by eye: side by side, one
 * over the other with a wipe between them, their difference, or a heatmap of
 * the pixels that differ. A developer's view, for `?renderer=compare`.
 *
 * Pixi's canvas is the one the board takes input on; Bevy's only shows.
 */
import type { CanvasCourierCompanion } from "#/canvas_courier/index.ts";
import { COMPARE_PRESETS, describeParity, parseComparePreset } from "./presets.ts";
import type { CompareParity, ComparePreset } from "./presets.ts";
import { css } from "#styled/css";
import type { SystemStyleObject } from "#styled/types";

const PRESET_STORAGE_KEY = "awbrn.compare.preset";

const styles = {
  frame: css.raw({
    position: "relative",
    display: "flex",
    width: "100%",
    height: "100%",
    overflow: "hidden",
    isolation: "isolate",
  }),
  pane: css.raw({
    position: "relative",
    flexBasis: "0",
    flexGrow: "1",
    flexShrink: "1",
    minWidth: "0",
    margin: "0",
  }),
  stacked: css.raw({ position: "absolute", inset: "0" }),
  /** Bevy's pane, over Pixi's, when stacked. */
  over: css.raw({ zIndex: "1", pointerEvents: "none" }),
  difference: css.raw({ mixBlendMode: "difference" }),
  dimmed: css.raw({ filter: "grayscale(1) brightness(0.35)" }),
  hidden: css.raw({ display: "none" }),
  heat: css.raw({
    position: "absolute",
    inset: "0",
    zIndex: "2",
    display: "block",
    width: "100%",
    height: "100%",
    imageRendering: "pixelated",
    pointerEvents: "none",
  }),
  caption: css.raw({
    position: "absolute",
    bottom: "{spacing.1}",
    paddingBlock: "0.5",
    paddingInline: "1.5",
    backgroundColor: "sheet",
    color: "text.secondary",
    fontSize: "13",
    pointerEvents: "none",
  }),
  captionLeft: css.raw({ left: "{spacing.1}" }),
  captionRight: css.raw({ right: "{spacing.1}" }),
  toolbar: css.raw({
    position: "absolute",
    top: "{spacing.1}",
    left: "{spacing.1}",
    zIndex: "3",
    display: "flex",
    flexWrap: "wrap",
    alignItems: "center",
    gap: "1",
    maxWidth: "calc(100% - 2 * {spacing.1})",
    padding: "1",
    backgroundColor: "sheet",
    color: "text",
    fontSize: "13",
  }),
  button: css.raw({
    paddingBlock: "0.5",
    paddingInline: "1.5",
    borderWidth: "1px",
    borderStyle: "solid",
    borderColor: "rule",
    backgroundColor: { base: "transparent", _hover: "paper.well" },
    color: "inherit",
    font: "inherit",
    cursor: "pointer",
  }),
  pressed: css.raw({
    borderColor: "mark",
    backgroundColor: { base: "mark", _hover: "mark" },
    color: "mark.on",
  }),
  readout: css.raw({ color: "text.secondary", whiteSpace: "nowrap" }),
  wipeLine: css.raw({
    position: "absolute",
    top: "0",
    width: "0",
    height: "100%",
    zIndex: "2",
    margin: "0",
    borderStyle: "none",
    borderWidth: "0",
    borderLeftWidth: "1px",
    borderLeftStyle: "solid",
    borderLeftColor: "{colors.mark}",
    pointerEvents: "none",
  }),
  wipeRange: css.raw({
    position: "absolute",
    left: "0",
    right: "0",
    bottom: "{spacing.6}",
    zIndex: "3",
    width: "100%",
    margin: "0",
    accentColor: "{colors.mark}",
    cursor: "ew-resize",
  }),
};

function apply(element: HTMLElement, ...looks: (SystemStyleObject | false)[]): void {
  element.className = css(...looks);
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
      preset === "difference" && styles.difference,
      preset === "heatmap" && styles.hidden,
    );
    bevyPane.style.clipPath = preset === "wipe" ? `inset(0 ${100 - wipe}% 0 0)` : "";
    line.style.left = `${wipe}%`;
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
    apply(line, styles.wipeLine, preset !== "wipe" && styles.hidden);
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
