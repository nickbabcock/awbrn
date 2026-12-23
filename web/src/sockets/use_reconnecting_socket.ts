import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useStore } from "zustand";
import { recheckSession } from "#/auth/recheck_session.ts";
import {
  newVersion,
  ReconnectingSocket,
  reopenIfSignedIn,
  socketUrl,
  type SocketPorts,
} from "./reconnecting_socket.ts";
import type { SocketState } from "./socket_machine.ts";

/** The page's half of a socket: what it is lent, and who hears it change. */
export interface SocketHooks<Stop extends string> extends SocketPorts {
  /**
   * Hear each change of the socket's state as it is made, in order with the
   * frames: the socket is open before its first frame, and closed before the
   * next socket's.
   */
  onState?: (state: SocketState<Stop>) => void;
}

/**
 * A socket to `path` on the page's host, made once for the component, and
 * kept open while `path` is not `null`. A new path opens a fresh socket in
 * place of the old. `stopFor` is read once, as the socket is made; the hooks
 * are read as they are called, so a fresh object each render is expected.
 *
 * A socket stopped as `signedOut` opens again if somebody is signed in now.
 */
export function useReconnectingSocket<Stop extends string>(
  path: string | null,
  stopFor: (code: number) => Stop | null,
  hooks: SocketHooks<Stop>,
): ReconnectingSocket<Stop> {
  const [socket] = useState(() => new ReconnectingSocket(stopFor));
  const hooksRef = useRef(hooks);
  hooksRef.current = hooks;

  // Heard before the socket below starts, so nothing it does goes unheard.
  useEffect(() => socket.store.subscribe((state) => hooksRef.current.onState?.(state)), [socket]);

  const queryClient = useQueryClient();
  useEffect(
    () => reopenIfSignedIn(socket, () => recheckSession(queryClient)),
    [queryClient, socket],
  );

  useEffect(() => {
    if (path === null) return;
    socket.start(socketUrl(window.location, path), {
      receive: (data) => hooksRef.current.receive(data),
      opened: () => hooksRef.current.opened?.(),
    });
    return () => socket.end();
  }, [socket, path]);

  return socket;
}

/** A slice of the socket's state, read again only when the socket moves. */
export function useSocketState<Stop extends string, T>(
  socket: ReconnectingSocket<Stop>,
  selector: (state: SocketState<Stop>) => T,
): T {
  return useStore(socket.store, selector);
}

/**
 * Whether the site has a new version, for a page that says so itself: while
 * it is mounted, the site's frame does not say it again.
 */
export function useNewVersionSaidHere(): boolean {
  // Before the first paint, so the frame's notice never shows with the page's.
  useLayoutEffect(() => {
    newVersion.setState((now) => ({ sayers: now.sayers + 1 }));
    return () => newVersion.setState((now) => ({ sayers: now.sayers - 1 }));
  }, []);
  return useStore(newVersion, (now) => now.isOut);
}

/** Whether the site has a new version that no page on screen says. */
export function useNewVersionUnsaid(): boolean {
  return useStore(newVersion, (now) => now.isOut && now.sayers === 0);
}
