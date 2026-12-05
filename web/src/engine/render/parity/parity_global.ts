/**
 * `window.__awbrnParity`: the comparison of Bevy's frames with Pixi's, and
 * frame stepping, for a script driving the page (or a developer at the
 * console). Installed in development and whenever `?renderer=compare`.
 */
import type { GameParity, GameRunner } from "../../game_runner.ts";
import type { FrameTimingSummary } from "../frame_timings.ts";
import type { ParityCaptureOptions } from "./capture.ts";
import type { ParityStatus } from "./control.ts";
import { captureImages } from "./schedule.ts";
import type { ParityCapture, ParityReport } from "./schedule.ts";

/** A report with its images as PNG data URLs, which survive being sent out of the page. */
export interface PortableParityReport extends ParityReport {
  images?: {
    heatmap?: string;
    bevy?: string;
    pixi?: string;
    /** Bevy, Pixi and the heatmap side by side, cut to the differing pixels and enlarged. */
    crop?: string;
  };
}

export interface StepFramesOptions {
  /** Seconds each frame advances the clock by; a 60th by default. */
  frameTime?: number;
  /** Compares each frame, keeping the images these options ask for. */
  capture?: ParityCaptureOptions | boolean;
}

export interface ParityGlobal {
  readonly runner: GameRunner;
  readonly renderer: GameRunner["renderer"];
  help(): string;
  parity(): Promise<ParityStatus | null>;
  capture(options?: ParityCaptureOptions): Promise<PortableParityReport>;
  stepFrames(count: number, options?: StepFramesOptions): Promise<PortableParityReport[]>;
  resume(): Promise<void>;
  setInterval(frames: number, tolerance?: number): Promise<void>;
  resetStats(): Promise<void>;
  timings(): Promise<FrameTimingSummary>;
}

const HELP = `__awbrnParity — Bevy vs Pixi, frame by frame (?renderer=compare)
  parity()                         last comparison and counts
  capture({heatmap, frames, tolerance})
                                   compare the next frame; heatmap/frames: true | "over"
  stepFrames(n, {frameTime, capture})
                                   pause, fix the frame time (1/60 s) and draw n frames,
                                   one per animation frame; capture compares each
  resume()                         run again, on the real clock
  setInterval(frames, tolerance)   compare unasked every n frames once the board changed; 0 stops
  resetStats()                     forget the counts
  timings()                        update and draw times of recent frames (ms)
  runner                           the GameRunner`;

declare global {
  interface Window {
    __awbrnParity?: ParityGlobal;
  }
}

/**
 * Points `window.__awbrnParity` at `runner`. The function returned takes it
 * away again, unless another runner has taken it since, so a disposed runner
 * is not kept alive by it.
 */
export function installParityGlobal(runner: GameRunner): () => void {
  if (typeof window === "undefined") return () => {};
  /** The comparisons, which only a game drawing with both renderers makes. */
  const comparing = async (): Promise<GameParity> => {
    const parity = await runner.parityControl();
    if (!parity) throw new Error("Comparing frames needs both renderers: ?renderer=compare");
    return parity;
  };
  const api: ParityGlobal = {
    runner,
    get renderer() {
      return runner.renderer;
    },
    help: () => HELP,
    parity: async () => (await runner.parityControl())?.status() ?? null,
    capture: async (options) => portable(await (await comparing()).capture(options)),
    stepFrames: async (count, { capture, ...options } = {}) => {
      if (!capture) {
        await (await runner.debug()).stepFrames(count, options);
        return [];
      }
      const parity = await comparing();
      const captures = await parity.stepAndCapture(count, {
        ...options,
        ...(capture === true ? {} : capture),
      });
      return Promise.all(captures.map(portable));
    },
    resume: async () => (await runner.debug()).resume(),
    setInterval: async (frames, tolerance) => (await comparing()).setInterval(frames, tolerance),
    resetStats: async () => (await comparing()).resetStats(),
    timings: async () => (await runner.debug()).timings(),
  };
  // The runner is reachable, but not walked by a console preview.
  Object.defineProperty(api, "runner", { enumerable: false, value: runner });
  window.__awbrnParity = api;
  return () => {
    if (window.__awbrnParity === api) delete window.__awbrnParity;
  };
}

async function portable(capture: ParityCapture): Promise<PortableParityReport> {
  const { report, images: { heatmap, bevy, pixi } = {} } = capture;
  if (!heatmap && !bevy && !pixi) return report;
  // The images are this call's to close, whether or not they convert.
  try {
    const images: NonNullable<PortableParityReport["images"]> = {};
    if (heatmap) images.heatmap = await png(heatmap);
    if (bevy) images.bevy = await png(bevy);
    if (pixi) images.pixi = await png(pixi);
    if (bevy && pixi && report.bounds) {
      images.crop = await png(crop(bevy, pixi, heatmap, report.bounds));
    }
    return { ...report, images };
  } finally {
    for (const image of captureImages(capture)) image.close();
  }
}

/** At most this many device pixels of each frame around the difference, before enlarging. */
const CROP_MAX = 160;
const CROP_PAD = 8;

function crop(
  bevy: ImageBitmap,
  pixi: ImageBitmap,
  heatmap: ImageBitmap | undefined,
  bounds: NonNullable<ParityReport["bounds"]>,
): OffscreenCanvas {
  const width = Math.min(CROP_MAX, bounds.width + 2 * CROP_PAD);
  const height = Math.min(CROP_MAX, bounds.height + 2 * CROP_PAD);
  const x = Math.max(0, Math.min(bevy.width - width, bounds.x - CROP_PAD));
  const y = Math.max(0, Math.min(bevy.height - height, bounds.y - CROP_PAD));
  const scale = Math.max(1, Math.floor(480 / Math.max(width, height)));
  const panes = heatmap ? [bevy, pixi, pixi] : [bevy, pixi];
  const gap = 4;
  const canvas = new OffscreenCanvas(
    panes.length * width * scale + (panes.length - 1) * gap,
    height * scale,
  );
  const context = canvas.getContext("2d")!;
  context.imageSmoothingEnabled = false;
  panes.forEach((image, i) => {
    const left = i * (width * scale + gap);
    context.drawImage(image, x, y, width, height, left, 0, width * scale, height * scale);
    if (i === 2 && heatmap) {
      // The heatmap over a dimmed Pixi frame.
      context.fillStyle = "rgba(0, 0, 0, 0.65)";
      context.fillRect(left, 0, width * scale, height * scale);
      context.drawImage(heatmap, x, y, width, height, left, 0, width * scale, height * scale);
    }
  });
  return canvas;
}

async function png(image: ImageBitmap | OffscreenCanvas): Promise<string> {
  let canvas: OffscreenCanvas;
  if (image instanceof OffscreenCanvas) {
    canvas = image;
  } else {
    canvas = new OffscreenCanvas(image.width, image.height);
    canvas.getContext("2d")!.drawImage(image, 0, 0);
  }
  const blob = await canvas.convertToBlob({ type: "image/png" });
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as string);
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
}
