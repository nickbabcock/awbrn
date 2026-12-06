/**
 * The compare view, loaded when a page first compares the renderers rather
 * than with every page.
 *
 * The canvas host asks for a layout as it makes the canvases, and it cannot
 * wait. This answers at once with a slot that holds the two canvases, and
 * puts the view's frame in it once the view has loaded.
 */
import type { CanvasCourierCompanion } from "#/canvas_courier/index.ts";
import type { CompareParity } from "./presets.ts";

/**
 * Lays out Bevy's canvas beside Pixi's, reading the comparisons from
 * `parity`, which fails until the game is made and gives null for a game
 * that does not compare.
 */
export type CompareView = (parity: () => Promise<CompareParity | null>) => CanvasCourierCompanion;

export function lazyCompanion(
  load: Promise<CompareView>,
  parity: () => Promise<CompareParity | null>,
): CanvasCourierCompanion {
  let disposed = false;
  let view: CanvasCourierCompanion | undefined;
  return {
    frame(primary, companion) {
      // Laid out as if the canvases were the container's own until then.
      const slot = document.createElement("div");
      slot.style.display = "contents";
      slot.appendChild(companion);
      slot.appendChild(primary);
      load.then(
        (makeView) => {
          if (disposed) return;
          view = makeView(parity);
          const refocus = primary === document.activeElement;
          slot.replaceChildren(view.frame(primary, companion));
          if (refocus) primary.focus({ preventScroll: true });
        },
        (error: unknown) => console.error("The compare view failed to load:", error),
      );
      return slot;
    },
    dispose() {
      disposed = true;
      view?.dispose?.();
    },
  };
}
