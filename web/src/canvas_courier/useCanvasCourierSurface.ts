import { useCallback, useLayoutEffect, useRef } from "react";
import { scriptFocusOptions } from "./input_modality";
import type { CanvasCourierHost } from "./host";
import { useGameFullscreen } from "./useGameFullscreen";

export function useCanvasCourierSurface({
  host,
  canvasClassName,
}: {
  host: CanvasCourierHost;
  canvasClassName: string;
}) {
  const surfaceRef = useRef<HTMLDivElement>(null);
  const canvasContainerRef = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    host.setClassName(canvasClassName);
  }, [host, canvasClassName]);

  useLayoutEffect(() => {
    const container = canvasContainerRef.current;
    if (!container) return;

    host.attach(container);
    return () => host.detach(container);
  }, [host]);

  // The board takes the keyboard back without the keyboard's ring when a
  // pointer was what the player last used: a menu a click opened, then a
  // click on its order, leaves the board ringed otherwise.
  const focus = useCallback(() => {
    host.canvas?.focus(scriptFocusOptions());
  }, [host]);

  const blur = useCallback(() => {
    host.canvas?.blur();
  }, [host]);

  const { enterFullscreen, exitFullscreen, isFullscreen, mode } = useGameFullscreen({
    focusSurface: focus,
    surfaceRef,
  });

  // Full screen built out of CSS moves the canvas with no event the transport
  // hears, and leaves its size alone where the board's box keeps its size.
  useLayoutEffect(() => {
    host.canvasMoved();
  }, [host, mode]);

  return {
    surfaceRef,
    canvasContainerRef,
    focus,
    blur,
    enterFullscreen,
    exitFullscreen,
    fullscreenMode: mode,
    isFullscreen,
  };
}
