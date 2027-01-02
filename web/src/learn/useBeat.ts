import { useEffect, useEffectEvent } from "react";

/** While `isOn`, ends it after `ms` or at any click or key, whichever comes first. */
export function useBeat(isOn: boolean, ms: number, onEnd: () => void): void {
  const end = useEffectEvent(onEnd);
  useEffect(() => {
    if (!isOn) return;
    const stop = new AbortController();
    const finish = () => {
      stop.abort();
      window.clearTimeout(timer);
      end();
    };
    const timer = window.setTimeout(finish, ms);
    // Not at the press: its click would then land on whatever comes next.
    window.addEventListener("click", finish, { signal: stop.signal });
    window.addEventListener("keydown", finish, { signal: stop.signal });
    return () => {
      stop.abort();
      window.clearTimeout(timer);
    };
  }, [isOn, ms]);
}
