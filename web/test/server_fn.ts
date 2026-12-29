interface ContextStore {
  run<T>(value: unknown, run: () => T): T;
}

function store(key: string): ContextStore {
  const found = (globalThis as Record<symbol, unknown>)[Symbol.for(`tanstack-start:${key}`)];
  if (!found) throw new Error(`TanStack Start has not registered ${key}`);
  return found as ContextStore;
}

export type ServerFnOutcome = { result?: unknown; error?: unknown };
export type ServerFnHandler = (opts: unknown) => Promise<ServerFnOutcome>;

/**
 * Run a server function through its real middleware, validator and handler.
 *
 * The test runner cannot resolve its HTTP route, so this leans on TanStack Start
 * internals (1.169) that an upgrade may rename: these two stores, and the
 * `<name>_createServerFn_handler` export of a `?tss-serverfn-split` module,
 * which the test imports.
 */
export function callServerFn(
  handler: ServerFnHandler,
  cookie: string,
  data: unknown,
): Promise<ServerFnOutcome> {
  const request = new Request("http://localhost/_serverFn/test", {
    method: "POST",
    headers: { cookie },
  });
  const start = {
    request,
    startOptions: {},
    contextAfterGlobalMiddlewares: {},
    executedRequestMiddlewares: new Set(),
    handlerType: "serverFn",
  };
  return store("event-storage").run({ request }, () =>
    store("start-storage-context").run(start, () => handler({ data, method: "POST", context: {} })),
  );
}
