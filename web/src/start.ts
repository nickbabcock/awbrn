import { createCsrfMiddleware, createMiddleware, createStart } from "@tanstack/react-start";
import { getResponseHeaders, setResponseHeader } from "@tanstack/react-start/server";
import { serverErrorMiddleware } from "#/server_error_middleware.ts";

const csrfMiddleware = createCsrfMiddleware({
  filter: (ctx) => ctx.handlerType === "serverFn",
});

const crossOriginIsolationMiddleware = createMiddleware().server(async ({ next }) => {
  const responseHeaders = getResponseHeaders();

  if (responseHeaders.get("Cross-Origin-Embedder-Policy") !== "require-corp") {
    setResponseHeader("Cross-Origin-Embedder-Policy", "require-corp");
  }

  if (responseHeaders.get("Cross-Origin-Opener-Policy") !== "same-origin") {
    setResponseHeader("Cross-Origin-Opener-Policy", "same-origin");
  }

  return next();
});

export const startInstance = createStart(() => ({
  requestMiddleware: [csrfMiddleware, crossOriginIsolationMiddleware],
  functionMiddleware: [serverErrorMiddleware],
}));
