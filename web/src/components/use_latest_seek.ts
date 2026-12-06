import { useEffect, useRef, useState } from "react";
import { LatestSeek, type LatestSeekOptions } from "./latest_seek.ts";

/**
 * A {@link LatestSeek} for one page, and whether it has a seek out. It sends
 * through the newest `send`, and nothing waiting is sent once the page has
 * gone.
 */
export function useLatestSeek<T>(
  send: (target: T) => boolean,
  options?: LatestSeekOptions<T>,
): [LatestSeek<T>, boolean] {
  const sendRef = useRef(send);
  sendRef.current = send;
  const [isSeeking, setIsSeeking] = useState(false);
  const [seek] = useState(
    () => new LatestSeek<T>((target) => sendRef.current(target), setIsSeeking, options),
  );
  useEffect(() => () => seek.reset(), [seek]);
  return [seek, isSeeking];
}
