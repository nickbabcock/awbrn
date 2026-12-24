import { useEffect, useEffectEvent, useRef, useState } from "react";
import type { GameRunner } from "#/engine/game_runner.ts";
import { useGameStore } from "#/engine/store.ts";
import { isKeyedElsewhere } from "#/canvas_courier/index.ts";
import { readyPowers } from "#/matches/components/Armies.tsx";
import { layerOpen } from "#/matches/components/review_keys.ts";
import type { ActivatablePowerLevel } from "#/replay/power_meter.ts";
import type { PlayerRosterEntry } from "#/wasm/awbrn_wasm.js";

/**
 * A CO power, chosen first and used by a second press. P chooses it and moves the keyboard to
 * the key that uses it; P again, or Escape, lets it go.
 */
export function useArmedPower({
  entry,
  focus,
  onActivate,
  runner,
}: {
  entry: PlayerRosterEntry | null;
  /** Hands the keyboard back to the board. */
  focus: () => void;
  /** Set while the army may use a power. */
  onActivate?: (level: ActivatablePowerLevel) => void;
  runner: GameRunner;
}) {
  const [armed, setArmed] = useState<ActivatablePowerLevel | null>(null);
  const goKeyRef = useRef<HTMLButtonElement>(null);
  const ready = entry && onActivate ? readyPowers(entry) : [];
  const strongest = ready.at(-1);
  const letGo = () => {
    setArmed(null);
    focus();
  };
  const spend = () => {
    if (armed !== null) onActivate?.(armed);
    letGo();
  };
  const onKey = useEffectEvent((event: KeyboardEvent) => {
    if (event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey) return;
    if (armed !== null && event.key === "Escape" && !layerOpen()) {
      event.preventDefault();
      event.stopImmediatePropagation();
      letGo();
      return;
    }
    if (event.key.toLowerCase() !== "p" || event.repeat || strongest === undefined) return;
    if (isKeyedElsewhere(event.target) || layerOpen()) return;
    event.preventDefault();
    if (armed === null) setArmed(strongest);
    else letGo();
  });
  useEffect(() => {
    const down = (event: KeyboardEvent) => onKey(event);
    window.addEventListener("keydown", down, { capture: true });
    return () => window.removeEventListener("keydown", down, { capture: true });
  }, []);
  useEffect(() => {
    if (armed !== null) goKeyRef.current?.focus();
  }, [armed]);

  // A chosen power is let go once it cannot be used, and as the board is: by
  // a unit in hand, an aim, orders or a build, or by the board's keys.
  useEffect(() => {
    if (ready.length === 0) setArmed(null);
  }, [ready.length]);
  const boardUse = useGameStore(
    (state) =>
      state.attackPreview ??
      state.unitActions ??
      state.productionOptions ??
      (state.inspectedUnit?.commanded ? state.inspectedUnit : null),
  );
  useEffect(() => {
    if (boardUse) setArmed(null);
  }, [boardUse]);
  useEffect(() => {
    const onFocus = (event: FocusEvent) => {
      if (event.target === runner.host.canvas) setArmed(null);
    };
    window.addEventListener("focusin", onFocus);
    return () => window.removeEventListener("focusin", onFocus);
  }, [runner]);

  return { arm: setArmed, armed, goKeyRef, letGo, ready, spend, strongest };
}

export type ArmedPowerState = ReturnType<typeof useArmedPower>;
