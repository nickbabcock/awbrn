import { useEffect, useEffectEvent, useState } from "react";

interface CloseWatcher {
  onclose: (() => void) | null;
  destroy(): void;
}

/**
 * Android's back closes what is open, not the page. Only a native dialog gets
 * that by itself. A browser without `CloseWatcher` (Safari) has no such back.
 */
export function useBackCloses(isOpen: boolean, onClose: () => void) {
  const close = useEffectEvent(onClose);
  // A watcher hears one back: a layer that stays open after it needs another.
  const [backs, setBacks] = useState(0);
  useEffect(() => {
    const Watcher = (window as { CloseWatcher?: new () => CloseWatcher }).CloseWatcher;
    if (!isOpen || !Watcher) return;
    const watcher = new Watcher();
    watcher.onclose = () => {
      close();
      setBacks((count) => count + 1);
    };
    return () => watcher.destroy();
  }, [isOpen, backs]);
}
