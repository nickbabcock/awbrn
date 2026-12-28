import { useSyncExternalStore, type ReactNode } from "react";
import { createPortal } from "react-dom";

/**
 * Stands its children over the page: at the end of the body, or of the element
 * that has the full screen, outside of which the browser draws nothing. The
 * server draws them in place.
 */
export function Layer({ children }: { children: ReactNode }) {
  const host = useSyncExternalStore(noChange, layerHost, () => null);
  return host === null ? children : createPortal(children, host);
}

const noChange = () => () => {};

let host: HTMLElement | undefined;

/** One element, moved as the full screen comes and goes: what is open in it stays as it is. */
function layerHost(): HTMLElement {
  if (!host) {
    host = document.createElement("div");
    document.addEventListener("fullscreenchange", placeHost);
  }
  if (!host.isConnected) placeHost();
  return host;
}

function placeHost() {
  const parent = document.fullscreenElement ?? document.body;
  if (!host || host.parentElement === parent) return;
  // Moving an element takes the focus from what is in it.
  const focused = host.contains(document.activeElement) ? document.activeElement : null;
  parent.appendChild(host);
  if (focused instanceof HTMLElement) focused.focus({ preventScroll: true });
}
