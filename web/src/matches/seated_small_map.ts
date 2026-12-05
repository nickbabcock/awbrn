import { useEffect, useEffectEvent, useState } from "react";
import type { GameRunner } from "#/engine/game_runner.ts";
import type { AwbrnMapDocument } from "#/maps/map_document.ts";

/**
 * A match's minimap, as an address for an image: the map's small picture
 * with each seat's holdings in the army it sat in, as the board draws them.
 * `mapKey` names the map's revision, which `map` is the document of, and
 * `armies` gives each seat's army, as an AWBW faction id, in seat order.
 *
 * The engine draws it in the browser from the map and the seats, so nothing
 * is stored for it. Until it is drawn, and while another map's or other
 * seats' is drawn, there is none: the map's own picture would show its
 * properties in the armies the map draws, which the seats may not sit in. The
 * same map sent again, as after a reconnect, keeps the picture it has.
 */
export function useSeatedSmallMap(
  runner: GameRunner,
  mapKey: string,
  map: AwbrnMapDocument | null,
  armies: readonly number[],
): string | null {
  // By value, so the same seats in a new list draw nothing again.
  const seats = armies.join(",");
  const [drawn, setDrawn] = useState<{ mapKey: string; seats: string; url: string } | null>(null);
  const hasMap = map !== null;
  const currentMap = useEffectEvent(() => map);

  useEffect(() => {
    const current = currentMap();
    if (current === null) return;
    let isCanceled = false;
    let url: string | null = null;
    const ids = seats === "" ? [] : seats.split(",").map(Number);
    runner
      .drawSeatedSmallMap(current, ids)
      .then((png) => {
        if (isCanceled) return;
        url = URL.createObjectURL(png);
        setDrawn({ mapKey, seats, url });
      })
      .catch((error: unknown) => {
        console.error("Error drawing the minimap:", error);
      });
    return () => {
      isCanceled = true;
      if (url === null) return;
      URL.revokeObjectURL(url);
      // The picture goes with its address: the same map and seats asked for
      // again have none until drawn again, rather than an address now dead.
      setDrawn((last) => (last?.url === url ? null : last));
    };
  }, [hasMap, mapKey, runner, seats]);

  return drawn !== null && drawn.mapKey === mapKey && drawn.seats === seats ? drawn.url : null;
}
