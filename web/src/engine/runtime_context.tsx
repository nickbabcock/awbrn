import { createContext, useContext, useEffect, useRef, type ReactNode } from "react";
import { useLocation } from "@tanstack/react-router";
import { useGameStore } from "./store";
import { GameRunner } from "./game_runner";
import { GameRuntimeRegistry } from "./runtime_registry";

const GameRuntimeContext = createContext<GameRuntimeRegistry | null>(null);

export function GameRuntimeProvider({ children }: { children: ReactNode }) {
  const pathname = useLocation({
    select: (location) => location.pathname,
  });
  const registryRef = useRef<GameRuntimeRegistry | null>(null);

  // Runners here may compare the renderers: the view's styles are compiled.
  // It loads only when a page compares them.
  registryRef.current ??= new GameRuntimeRegistry(
    () =>
      new GameRunner({
        compareView: () =>
          import("./render/compare/compare_view").then((view) => view.compareCompanion),
      }),
    {
      onDisposeGameState: () => {
        useGameStore.getState().actions.reset();
      },
    },
  );

  useEffect(() => {
    registryRef.current?.syncPathname(pathname);
  }, [pathname]);

  useEffect(() => {
    return () => {
      registryRef.current?.disposeAll();
    };
  }, []);

  return (
    <GameRuntimeContext.Provider value={registryRef.current}>
      {children}
    </GameRuntimeContext.Provider>
  );
}

function useGameRuntimeRegistry(): GameRuntimeRegistry {
  const registry = useContext(GameRuntimeContext);
  if (!registry) {
    throw new Error("GameRuntimeProvider is required for game runtime hooks.");
  }

  return registry;
}

export function useReplayRunner() {
  return useGameRuntimeRegistry().getReplayRunner();
}

export function useActiveMatchRunner() {
  return useGameRuntimeRegistry().getActiveMatchRunner();
}

export function useMapEditorRunner() {
  return useGameRuntimeRegistry().getMapEditorRunner();
}
