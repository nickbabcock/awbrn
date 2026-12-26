/**
 * Canvas Courier is an input event pipeline for offscreen canvases in web
 * workers.
 *
 * It handles plumbing all canvas-related input events (pointer, keyboard,
 * wheel, focus, resize, and visibility) from the UI thread to the worker.
 * Events are written atomically into a SharedArrayBuffer ring buffer, which
 * bypasses postMessage entirely to avoid serialization overhead and to keep
 * input on a dedicated channel, leaving the worker's message port free for
 * application use. The worker side drains the buffer via
 * `SharedCanvasInputReader`.
 *
 * The ring buffer holds up to 511 events (512 slots, one sacrificed to
 * distinguish full from empty). Events are dropped when the buffer is full.
 *
 * This library is analogous to winit in many aspects.
 *
 * `CanvasCourierHost` owns the canvas and transfers it to a worker once.
 * `useCanvasCourierSurface` puts the canvas in a component container.
 * The host keeps the canvas when the component is removed.
 *
 * Styling contract: the canvas element must have `width: 100%; height: 100%`
 * CSS so that it fills its container. The canvas must also have no padding or
 * border (the Safari fallback reads `contentRect`, which excludes those).
 * Canvas Courier sets `touch-action: none` on attached canvases because these
 * surfaces own touch gestures while attached.
 *
 * Note: SharedArrayBuffer requires cross-origin isolation (COOP/COEP headers).
 *
 * [0]: https://nolanlawson.com/2019/08/14/browsers-input-events-and-frame-throttling/
 */

export { CanvasCourierTransport } from "./dom_transport";
export {
  SharedCanvasInputReader,
  SharedCanvasEventType,
  SharedCanvasEventAction,
  SharedCanvasPointerKind,
  SharedCanvasWheelDeltaMode,
  SharedCanvasModifierBits,
  type CanvasSize,
  type SharedCanvasInputConfig,
  type SharedCanvasDecodedEvent,
} from "./ring_buffer";
export { CanvasCourierHost } from "./host";
export { useCanvasCourierSurface } from "./useCanvasCourierSurface";
export type { GameFullscreenMode } from "./useGameFullscreen";
export type { CanvasCourierCompanion, CanvasCourierSurface } from "./types";
export type { CanvasCourierHostOptions } from "./host";
export { pressBoardKey } from "./press_key";
export { isField, isKeyedElsewhere, usePageBoardKeys } from "./page_board_keys";
export { inputModality, scriptFocusOptions, type InputModality } from "./input_modality";
