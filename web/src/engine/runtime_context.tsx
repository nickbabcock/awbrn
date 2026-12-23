import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import { useLocation } from "@tanstack/react-router";
import { useGameStore } from "./store";
import { GameRunner, type EngineFailure } from "./game_runner";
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

/**
 * The replay runner the registry holds when called. Work that resumes after
 * an await asks for it then, rather than using the runner a render captured:
 * moving between the pages that share it disposes that one once the new
 * page's first effects have run, and a disposed runner refuses what it is
 * asked.
 */
export function useCurrentReplayRunner(): () => GameRunner {
  const registry = useGameRuntimeRegistry();
  return useCallback(() => registry.getReplayRunner(), [registry]);
}

export function useActiveMatchRunner() {
  return useGameRuntimeRegistry().getActiveMatchRunner();
}

export function useMapEditorRunner() {
  return useGameRuntimeRegistry().getMapEditorRunner();
}

/** Why `runner` has no engine, or null while it has one or one is on its way. */
export function useEngineFailure(runner: GameRunner): EngineFailure | null {
  return useSyncExternalStore(
    runner.onEngineFailure,
    () => runner.engineFailure,
    () => null,
  );
}
